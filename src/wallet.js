/**
 * FLOP testnet wallet page (unofficial).
 *
 * What it keeps: for each wallet, its public address and its Polkadot JSON keystore exactly as encrypted. A key is
 * only ever unlocked in memory, with the password typed for that one transfer, and locked again right after signing.
 * What it talks to: the testnet node (pinned to the published genesis hash) for balance, vouchers, fees and the
 * transfer itself, and the public explorer for the list of recent transactions.
 */
import { ApiPromise, WsProvider } from "@polkadot/api";
import { Keyring } from "@polkadot/keyring";
import { blake2AsU8a, cryptoWaitReady, decodeAddress, encodeAddress, mnemonicGenerate, mnemonicValidate } from "@polkadot/util-crypto";
import { hexToU8a, stringToU8a, u8aConcat, u8aToHex } from "@polkadot/util";

const NET = {
  rpc: "wss://testnet.flop.network",
  genesis: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
  explorer: "https://testnet.flopscan.io",
  faucet: "https://faucet.flop.network",
  ss58: 42,
  decimals: 18,
};
const UNIT = 10n ** BigInt(NET.decimals);
const $ = (s) => document.querySelector(s);
/** The toolbar popup (popup.html) or the full page (wallet.html): the same code, the popup leaves importing to the page. */
const POPUP = document.body.classList.contains("popup");
/** Opens the full page (in a tab, from the popup), at `hash`. Outside an extension it simply navigates. */
function openPage(hash = "") {
  const url = `wallet.html${hash}`;
  if (typeof chrome !== "undefined" && chrome.tabs && chrome.runtime?.getURL) {
    chrome.tabs.create({ url: chrome.runtime.getURL(url) });
    if (POPUP) window.close();
  } else location.href = url;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- storage: the extension's own store; plain localStorage when the page is opened outside the extension ----------
const ext = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;
const store = {
  async get(key, fallback) {
    if (ext) return (await chrome.storage.local.get(key))[key] ?? fallback;
    try {
      const v = localStorage.getItem(`flopw:${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  async set(key, value) {
    if (ext) return chrome.storage.local.set({ [key]: value });
    localStorage.setItem(`flopw:${key}`, JSON.stringify(value));
  },
};

// ---------- small helpers ----------
let toastTimer = null;
function toast(msg, ms = 3200) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-5)}` : "?");
/** Raw units (18 decimals) → a decimal string, trimmed, at most `dp` decimals (cut, never rounded up). */
function fmt(raw, dp = 6) {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const int = v / UNIT;
  const frac = (v % UNIT).toString().padStart(NET.decimals, "0").slice(0, dp).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
/** "1.5" → raw units, exactly. null = not a positive amount with at most 18 decimals (a comma is refused: "1,5" and "1,000" read differently around the world). */
function parseAmount(text) {
  const t = String(text).trim().replace(/\s/g, "");
  if (!/^\d+(\.\d{1,18})?$/.test(t)) return null;
  const [i, f = ""] = t.split(".");
  const raw = BigInt(i) * UNIT + BigInt(f.padEnd(NET.decimals, "0"));
  return raw > 0n ? raw : null;
}
/** A valid account address, re-encoded for this network. null = not an address. */
function normAddress(text) {
  try {
    const pub = decodeAddress(String(text).trim());
    return pub.length === 32 ? encodeAddress(pub, NET.ss58) : null;
  } catch {
    return null;
  }
}
const when = (ms) => new Date(ms).toLocaleString(undefined, { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });

// ---------- state ----------
const state = { wallets: [], active: null, data: {}, api: null, connecting: null, instruments: null, importing: false, pending: null, sending: false };
const activeWallet = () => state.wallets.find((w) => w.address === state.active) || null;
async function saveWallets() {
  await store.set("wallets", state.wallets);
  await store.set("active", state.active);
}

// ---------- the node ----------
function setNet(kind, text) {
  $("#net").className = `net ${kind}`;
  $("#net").title = text;
  $("#netText").textContent = text;
}
/** One connection for the page. The runtime metadata is kept between visits, so later visits connect in a moment. */
function connect() {
  if (state.api) return Promise.resolve(state.api);
  if (state.connecting) return state.connecting;
  setNet("", "connecting to FLOP testnet…");
  state.connecting = (async () => {
    const cached = await store.get("metadata", null);
    const provider = new WsProvider(NET.rpc, 2500, {}, 60_000);
    const api = await ApiPromise.create({ provider, noInitWarn: true, ...(cached ? { metadata: { [cached.key]: cached.hex } } : {}) });
    if (api.genesisHash.toHex().toLowerCase() !== NET.genesis) {
      await api.disconnect();
      throw new Error("this node is not the published FLOP testnet (another genesis hash); the extension will not use it");
    }
    const key = `${api.genesisHash.toHex()}-${api.runtimeVersion.specVersion.toString()}`;
    if (!cached || cached.key !== key) store.set("metadata", { key, hex: api.runtimeMetadata.toHex() }).catch(() => {});
    api.on("disconnected", () => setNet("bad", "connection lost · reconnecting…"));
    api.on("connected", () => setNet("ok", "connected to FLOP testnet"));
    state.api = api;
    setNet("ok", "connected to FLOP testnet");
    return api;
  })().catch((e) => {
    state.connecting = null;
    setNet("bad", "not connected");
    throw e;
  });
  return state.connecting;
}

/** The voucher instruments of the running campaign: id and who earns it (Agent, Miner, …). Read once per visit. */
async function instruments(api) {
  if (state.instruments) return state.instruments;
  const entries = await api.query.ledger.instruments.entries();
  state.instruments = entries.map(([k, v]) => {
    const h = v.toHuman() || {};
    const src = typeof h.source === "string" ? h.source : h.source && typeof h.source === "object" ? Object.keys(h.source)[0] : "?";
    return { id: k.args[0].toHex(), source: src };
  });
  return state.instruments;
}

async function loadWallet(address) {
  const api = await connect();
  const [acc, mult, header, ins] = await Promise.all([
    api.query.system.account(address),
    api.query.transactionPayment.nextFeeMultiplier(),
    api.rpc.chain.getHeader(),
    instruments(api).catch(() => []),
  ]);
  const free = acc.data.free.toBigInt(), reserved = acc.data.reserved.toBigInt(), frozen = acc.data.frozen.toBigInt();
  const locked = frozen > reserved ? frozen - reserved : 0n;
  const vouchers = [];
  if (ins.length && api.query.assets?.account) {
    const rows = await api.query.assets.account.multi(ins.map((i) => [i.id, address]));
    rows.forEach((r, n) => vouchers.push({ source: ins[n].source, units: r.isSome ? r.unwrap().balance.toBigInt() : 0n }));
  }
  state.data[address] = {
    usable: free > locked ? free - locked : 0n, free, nonce: acc.nonce.toNumber(), vouchers,
    feeMult: Number(mult.toBigInt() / 10n ** 12n) / 1e6, block: header.number.toNumber(), at: Date.now(), error: null,
  };
}

async function loadHistory(address) {
  // the explorer answers extension pages only (it sends no CORS headers); elsewhere this list simply stays hidden
  const r = await fetch(`${NET.explorer}/api/accounts/${address}/transactions`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`explorer HTTP ${r.status}`);
  const j = await r.json();
  const rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
  return rows.slice(0, POPUP ? 5 : 12).map((t) => ({ at: Number(t.timestamp) || 0, hash: String(t.hash || ""), what: `${t.section}.${t.method}`, ok: t.success === true, mine: t.sender === address }));
}

async function refresh() {
  const w = activeWallet();
  if (!w) return render();
  $("#refresh").disabled = true;
  try {
    await loadWallet(w.address);
  } catch (e) {
    state.data[w.address] = { ...(state.data[w.address] || {}), error: e instanceof Error ? e.message : String(e) };
  } finally {
    $("#refresh").disabled = false;
  }
  render();
  loadHistory(w.address).then((rows) => {
    if (state.active !== w.address) return;
    $("#history").hidden = !rows.length;
    $("#txs").innerHTML = rows.map((t) => `<div class="tx${t.ok ? "" : " fail"}"><span class="t">${t.at ? esc(when(t.at)) : ""}</span><span class="m">${esc(t.what)}${t.mine ? "" : " · from another account"}${t.ok ? "" : " · failed"}</span><a href="${esc(`${NET.explorer}/transactions/${t.hash}`)}" target="_blank" rel="noopener">view ↗</a></div>`).join("");
  }).catch(() => { $("#history").hidden = true; });
}

// ---------- rendering ----------
function render() {
  const w = activeWallet();
  const has = state.wallets.length > 0;
  $("#walletBar").hidden = !has;
  $("#empty").hidden = has || state.importing;
  $("#importCard").hidden = !state.importing;
  $("#overview").hidden = !w;
  $("#send").hidden = !w || Boolean(w.watch);
  $("#faucet").hidden = !w || Boolean(w.watch);
  $("#stuck").hidden = !w || Boolean(w.watch);
  if (!w) $("#history").hidden = true;
  const pick = $("#walletPick");
  pick.innerHTML = state.wallets.map((x, i) => `<option value="${esc(x.address)}"${x.address === state.active ? " selected" : ""}>${x.watch ? "Watched" : `Wallet ${i + 1}`} · ${esc(short(x.address))}</option>`).join("");
  if (!w) return;
  const d = state.data[w.address];
  $("#addr").textContent = w.address;
  $("#explorerLink").href = `${NET.explorer}/account/${w.address}`;
  $("#watchTag").hidden = !w.watch;
  $("#exportBtn").hidden = Boolean(w.watch);
  $("#bal").textContent = d && d.usable !== undefined ? fmt(d.usable) : "–";
  const agent = d?.vouchers?.find((v) => /^agent$/i.test(v.source));
  $("#vAgent").textContent = d?.vouchers ? fmt(agent ? agent.units : 0n) : "–";
  const others = (d?.vouchers || []).filter((v) => v !== agent && v.units > 0n);
  $("#vOther").textContent = others.length ? others.map((v) => `${v.source}: ${fmt(v.units)}`).join(" · ") : "earned only by paying miners";
  $("#nonce").textContent = d && d.nonce !== undefined ? String(d.nonce) : "–";
  $("#updated").textContent = d?.at ? `updated ${when(d.at)} · block ${d.block.toLocaleString("en-US")}` : "";
  const err = $("#readErr");
  err.hidden = !d?.error;
  err.textContent = d?.error ? `Could not read from the node (${d.error}). The FLOP testnet node is often slow; press ↻ Refresh in a few minutes.` : "";
  $("#feeNote").textContent = d?.feeMult ? `Network fees right now: ${d.feeMult >= 2 ? `${d.feeMult.toLocaleString("en-US", { maximumFractionDigits: 1 })}× the normal level (the chain is congested)` : "normal"}. The exact fee is shown when you press Review.` : "The network fee is calculated when you press Review.";
  $("#confirm").hidden = !state.pending;
  $("#review").disabled = state.sending;
  $("#sendBtn").disabled = state.sending;
}

// ---------- importing ----------
function showImport(on) {
  if (on && POPUP) return openPage("#import");
  state.importing = on;
  $("#imErr").hidden = true;
  for (const id of ["#imFilePass", "#imSecret", "#imNewPass", "#imNewPass2", "#imWatch", "#crPass", "#crPass2"]) $(id).value = "";
  if (!on) {
    draftPhrase = null;
    $("#crWords").innerHTML = "";
    $("#crStep2").hidden = true;
    $("#crGen").hidden = false;
  }
  $("#imFile").value = "";
  render();
  if (on) $("#importCard").scrollIntoView({ block: "start", behavior: "smooth" });
}
function importError(msg) {
  const e = $("#imErr");
  e.textContent = msg;
  e.hidden = false;
}
async function addWallet(w) {
  const had = state.wallets.find((x) => x.address === w.address);
  // a wallet with its key replaces a watch-only entry of the same address; a second copy of the same key is refused
  if (had && !had.watch && !w.watch) throw new Error(`Wallet ${short(w.address)} is already in the extension`);
  if (had && w.watch) throw new Error(`Address ${short(w.address)} is already in the extension`);
  state.wallets = state.wallets.filter((x) => x.address !== w.address).concat([w]);
  state.active = w.address;
  await saveWallets();
  showImport(false);
  toast(`Added ${w.watch ? "address" : "wallet"} ${short(w.address)} · next time, click the extension's icon in the toolbar`, 6000);
  refresh();
}
const keyring = () => new Keyring({ ss58Format: NET.ss58 });
/**
 * Unlocks a pair with the password as typed, or with the same text in the other Unicode form: an accented letter can
 * reach a program as one character or as a letter plus a mark, depending on the keyboard and the program it was typed in.
 */
function unlock(pair, pass) {
  for (const p of new Set([pass, pass.normalize("NFC"), pass.normalize("NFD")])) {
    try {
      pair.decodePkcs8(p);
      return true;
    } catch { /* the next form */ }
  }
  return false;
}

async function importFile() {
  const f = $("#imFile").files[0];
  const pass = $("#imFilePass").value;
  if (!f) return importError("Choose the wallet backup file (.json) first.");
  if (!pass) return importError("Enter the password of that file.");
  if (f.size > 100_000) return importError("This file is too large to be a wallet backup.");
  let json;
  try {
    json = JSON.parse((await f.text()).replace(/^﻿/, ""));
  } catch {
    return importError("This is not a wallet backup file (its content is not JSON).");
  }
  const type = Array.isArray(json?.encoding?.content) ? json.encoding.content[1] : null;
  if (!json || typeof json.encoded !== "string" || !type) return importError("This is not a Polkadot-style JSON keystore.");
  if (type !== "ed25519" && type !== "sr25519") return importError(`Key type "${type}" cannot be used for a FLOP wallet (ed25519 or sr25519 is needed).`);
  let pair;
  try {
    pair = keyring().addFromJson(json);
  } catch {
    return importError("This keystore file could not be read.");
  }
  if (!unlock(pair, pass)) return importError("Wrong password for this file. It is the password that was set when the file was created; check Caps Lock and the keyboard language.");
  const address = pair.address;
  pair.lock();
  // the file is kept as it came: already encrypted with that password
  await addWallet({ address, type, json, addedAt: Date.now() }).catch((e) => importError(e.message));
}

async function importSecret() {
  const secret = $("#imSecret").value.trim().replace(/^["'`]+|["'`]+$/g, "");
  const type = $("#imType").value;
  const p1 = $("#imNewPass").value, p2 = $("#imNewPass2").value;
  const hex = secret.replace(/\s+/g, "");
  const isSeed = /^(0x)?[0-9a-fA-F]{64}$/.test(hex);
  const words = secret.toLowerCase().split(/\s+/).filter(Boolean);
  if (!isSeed && ![12, 15, 18, 21, 24].includes(words.length)) return importError(`A 64-character hex seed or a 12–24 word phrase is needed (this has ${words.length} word${words.length === 1 ? "" : "s"}).`);
  if (!isSeed && !mnemonicValidate(words.join(" "))) return importError("The recovery phrase is not valid (a wrong word, or the wrong order).");
  if (p1.length < 8) return importError("The password needs at least 8 characters.");
  if (p1 !== p2) return importError("The two passwords are not the same.");
  let json, address;
  try {
    const pair = keyring().addFromUri(isSeed ? (hex.startsWith("0x") ? hex : `0x${hex}`) : words.join(" "), {}, type);
    address = pair.address;
    json = pair.toJson(p1);
    pair.lock();
  } catch (e) {
    return importError(`Could not make a wallet from this key (${e instanceof Error ? e.message : e}).`);
  }
  $("#imSecret").value = "";
  await addWallet({ address, type, json, addedAt: Date.now() }).catch((e) => importError(e.message));
}

async function importWatch() {
  const address = normAddress($("#imWatch").value);
  if (!address) return importError("This is not a valid FLOP address (it starts with 5 and is 48 characters long).");
  await addWallet({ address, watch: true, addedAt: Date.now() }).catch((e) => importError(e.message));
}

// ---------- signing and submitting one transaction ----------
/**
 * Signs `tx` with `pair` and follows it to finality. `progress(html)` reports the steps. Resolves to
 * { kind: "done" | "failed" | "unknown", why?, hash }; "unknown" = no final answer within the time.
 */
async function submit(api, tx, pair, progress) {
  let unsub = null;
  let hash = null;
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ kind: "unknown", hash }), 4 * 60_000);
      tx.signAndSend(pair, { nonce: -1 }, (res) => {
        hash = tx.hash.toHex();
        if (res.dispatchError) {
          let why = res.dispatchError.toString();
          if (res.dispatchError.isModule) {
            const m = api.registry.findMetaError(res.dispatchError.asModule);
            why = `${m.section}.${m.name}`;
          }
          clearTimeout(timer);
          return resolve({ kind: "failed", why, hash });
        }
        if (res.status.isInBlock) progress?.(hash);
        if (res.status.isFinalized) {
          clearTimeout(timer);
          resolve({ kind: "done", hash, events: res.events });
        }
        if (res.isError || res.status.isInvalid || res.status.isDropped || res.status.isUsurped) {
          clearTimeout(timer);
          resolve({ kind: "failed", why: `the node reported ${res.status.type}`, hash });
        }
      }).then((u) => { unsub = u; }, (e) => { clearTimeout(timer); reject(Object.assign(e instanceof Error ? e : new Error(String(e)), { hash })); });
    });
  } finally {
    if (unsub) unsub();
  }
}
const txLink = (hash) => (hash ? `<a href="${esc(`${NET.explorer}/transactions/${hash}`)}" target="_blank" rel="noopener">View on the explorer ↗</a>` : "");
/** A pair of the active wallet unlocked with `pass`, or null. The caller locks it when done. */
function unlockActive(pass) {
  const w = activeWallet();
  if (!w || !w.json || !pass) return null;
  const pair = keyring().addFromJson(w.json);
  return unlock(pair, pass) ? pair : null;
}

// ---------- sending ----------
function showResult(kind, html) {
  const r = $("#result");
  r.className = `result ${kind}`;
  r.innerHTML = html;
  r.hidden = false;
}
/** What the chain keeps untouchable in an account that stays alive. */
const existential = (api) => api.consts.balances.existentialDeposit.toBigInt();

async function review() {
  const w = activeWallet();
  if (!w || w.watch) return;
  $("#result").hidden = true;
  const to = normAddress($("#to").value);
  if (!to) return showResult("bad", "The recipient address is not valid. A FLOP address starts with 5 and is 48 characters long.");
  if (to === w.address) return showResult("bad", "The recipient is this same wallet.");
  const amount = parseAmount($("#amount").value);
  if (amount === null) return showResult("bad", "The amount is not valid. Use a dot for decimals, for example 1.5");
  $("#review").disabled = true;
  try {
    const api = await connect();
    await loadWallet(w.address);
    const d = state.data[w.address];
    const fee = (await api.tx.balances.transferKeepAlive(to, amount).paymentInfo(w.address)).partialFee.toBigInt();
    const keep = existential(api);
    const left = d.usable - amount - fee;
    if (left < keep) {
      const max = d.usable - fee - keep;
      return showResult("bad", `Not enough FLOP. The wallet holds ${fmt(d.usable)} FLOP, the fee is about ${fmt(fee)} FLOP, and the chain keeps at least ${fmt(keep)} FLOP in a wallet. The most you can send is ${max > 0n ? fmt(max) : "0"} FLOP.`);
    }
    state.pending = { from: w.address, to, amount, fee };
    $("#cFrom").textContent = w.address;
    $("#cTo").textContent = to;
    $("#cAmount").textContent = `${fmt(amount, 18)} FLOP`;
    $("#cFee").textContent = `${fmt(fee)} FLOP`;
    $("#cLeft").textContent = `${fmt(left)} FLOP`;
    const warn = $("#cWarn");
    warn.hidden = d.feeMult < 2;
    warn.textContent = d.feeMult >= 2 ? `Network fees are ${d.feeMult.toLocaleString("en-US", { maximumFractionDigits: 1 })}× the normal level right now. If this is not urgent, wait a few minutes and review again.` : "";
    $("#pass").value = "";
    render();
    $("#pass").focus();
  } catch (e) {
    showResult("bad", `Could not calculate the fee (${esc(e instanceof Error ? e.message : e)}). The testnet node is often slow; try again in a few minutes.`);
  } finally {
    $("#review").disabled = false;
  }
}

async function useMax() {
  const w = activeWallet();
  if (!w) return;
  try {
    const api = await connect();
    await loadWallet(w.address);
    const d = state.data[w.address];
    // the fee does not depend on the amount; a little is left on top of it in case the multiplier moves before sending
    const dest = normAddress($("#to").value) || w.address;
    const fee = (await api.tx.balances.transferKeepAlive(dest, 1n).paymentInfo(w.address)).partialFee.toBigInt();
    const max = d.usable - (fee * 3n) / 2n - existential(api);
    if (max <= 0n) return showResult("bad", `The wallet holds ${fmt(d.usable)} FLOP: nothing is left to send after the fee and the amount the chain keeps in a wallet.`);
    $("#amount").value = fmt(max, 6).replace(/,/g, "");
    render();
  } catch (e) {
    showResult("bad", `Could not calculate it (${esc(e instanceof Error ? e.message : e)}).`);
  }
}

async function send() {
  const w = activeWallet();
  const p = state.pending;
  if (!w || !p || p.from !== w.address || state.sending) return;
  const pair = unlockActive($("#pass").value);
  if (!$("#pass").value) return toast("Enter the wallet password");
  if (!pair) return showResult("bad", "Wrong wallet password. Nothing was sent.");
  $("#pass").value = "";
  state.sending = true;
  render();
  showResult("wait", "Signing and sending… keep this page open.");
  try {
    const api = await connect();
    const r = await submit(api, api.tx.balances.transferKeepAlive(p.to, p.amount), pair, (hash) => showResult("wait", `In a block, waiting for finality… ${txLink(hash)}`));
    if (r.kind === "done") showResult("ok", `<b>✓ Sent ${esc(fmt(p.amount, 18))} FLOP</b> to <code>${esc(short(p.to))}</code>. ${txLink(r.hash)}`);
    else if (r.kind === "failed") showResult("bad", `<b>The transfer did not go through</b> (${esc(r.why)}). No FLOP left the wallet; only the fee is spent if the transaction reached a block. ${txLink(r.hash)}`);
    else showResult("wait", `No result after 4 minutes (the testnet node is slow). <b>Do not send again yet</b>: look at the transaction on the explorer first. ${txLink(r.hash)}`);
    state.pending = null;
  } catch (e) {
    showResult("bad", `Could not send (${esc(e instanceof Error ? e.message : e)}). ${e?.hash ? `The transaction may have reached the node: ${txLink(e.hash)}` : "Nothing left the wallet."}`);
  } finally {
    try { pair.lock(); } catch { /* already locked */ }
    state.sending = false;
    render();
    refresh();
  }
}

// ---------- creating a wallet ----------
let draftPhrase = null;
function showPhrase() {
  draftPhrase = mnemonicGenerate(12);
  $("#crWords").innerHTML = draftPhrase.split(" ").map((w) => `<li>${esc(w)}</li>`).join("");
  $("#crSaved").checked = false;
  $("#crStep2").hidden = false;
  $("#crGen").hidden = true;
  updateCreate();
}
function updateCreate() {
  $("#crGo").disabled = !draftPhrase || !$("#crSaved").checked;
}
async function createWallet() {
  const p1 = $("#crPass").value, p2 = $("#crPass2").value;
  if (!draftPhrase) return;
  if (p1.length < 8) return importError("The password needs at least 8 characters.");
  if (p1 !== p2) return importError("The two passwords are not the same.");
  let json, address;
  try {
    const pair = keyring().addFromUri(draftPhrase, {}, "ed25519");
    address = pair.address;
    json = pair.toJson(p1);
    pair.lock();
  } catch (e) {
    return importError(`Could not create the wallet (${e instanceof Error ? e.message : e}).`);
  }
  await addWallet({ address, type: "ed25519", json, created: true, addedAt: Date.now() }).catch((e) => importError(e.message));
  draftPhrase = null;
  $("#crWords").innerHTML = "";
  $("#crStep2").hidden = true;
  $("#crGen").hidden = false;
  $("#crPass").value = $("#crPass2").value = "";
}

// ---------- the testnet faucet ----------
/**
 * A signed agent claim, as the faucet's own guide describes it (flop.network/llms.txt, "Get Testnet FLOP"): the
 * wallet's key signs `flop-faucet-agent/v1|<genesis>|<address>|<nonce>`. A claim whose outcome is unknown (no answer)
 * is repeated with the same nonce, which never pays twice; after a final answer, or a "busy" refusal, a new nonce.
 */
const claimKey = (address) => `claim:${address}`;
async function faucetGet(pathname) {
  const r = await fetch(`${NET.faucet}${pathname}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`faucet ${pathname} answered HTTP ${r.status}`);
  return r.json();
}
/** One claim. Returns { done, retryInMs, html, kind }. Never throws for an answer from the faucet. */
async function claimOnce(pair) {
  const address = pair.address;
  const chain = await faucetGet("/chain");
  if (chain.network !== "testnet" || String(chain.genesisHash).toLowerCase() !== NET.genesis) throw new Error("the faucet does not report the published FLOP testnet; nothing was signed");
  const limits = await faucetGet("/limits");
  const f = limits?.faucet || {};
  const path = typeof f.agent?.claimPath === "string" && /^\/[A-Za-z0-9/_-]{1,80}$/.test(f.agent.claimPath) ? f.agent.claimPath : null;
  if (!path) throw new Error("the faucet does not offer agent claims right now");
  if (f.status !== "open") return { done: false, retryInMs: 30 * 60_000, kind: "wait", html: `The faucet is not paying out right now (status “${esc(f.status || "?")}”). Try again later.` };
  const pending = await store.get(claimKey(address), null);
  const nonce = pending?.nonce || String(Date.now());
  await store.set(claimKey(address), { nonce, at: Date.now() });
  const signature = u8aToHex(pair.sign(stringToU8a(`flop-faucet-agent/v1|${NET.genesis}|${address}|${nonce}`)));
  let r, body = {};
  try {
    r = await fetch(`${NET.faucet}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ address, nonce, signature }), signal: AbortSignal.timeout(45_000) });
    body = await r.json().catch(() => ({}));
  } catch {
    // no answer: the faucet may have paid; the same nonce is asked again and is never paid twice
    return { done: false, retryInMs: 90_000, kind: "wait", html: "The faucet did not answer. The tool will ask again with the same claim (it is never paid twice)." };
  }
  const reason = String(body.reason || body.error || "");
  const retry = Number(body.retryAfterSeconds) > 0 ? Number(body.retryAfterSeconds) * 1000 : Number(r.headers.get("retry-after")) > 0 ? Number(r.headers.get("retry-after")) * 1000 : 60_000;
  if (r.ok && body.success !== false) {
    await store.set(claimKey(address), null);
    const tx = typeof body.txHash === "string" ? body.txHash : null;
    return { done: true, kind: "ok", html: `<b>✓ The faucet sent ${esc(body.amount ?? "?")} FLOP.</b> It shows in the balance once the transfer is final (about a minute). ${txLink(tx)}` };
  }
  if (r.status === 503 || /busy|queue/i.test(reason)) {
    // nothing was paid; the next try signs a new claim
    await store.set(claimKey(address), null);
    return { done: false, retryInMs: Math.max(retry, 60_000), kind: "wait", html: "The faucet is overloaded (for everyone, not only this wallet). Nothing was paid." };
  }
  if (/^daily_cap$/i.test(reason)) return { done: false, retryInMs: Math.max(retry, 60_000), kind: "wait", html: "The faucet's shared daily limit is full; room frees up over time." };
  await store.set(claimKey(address), null);
  if (/agent_daily_cap/i.test(reason)) {
    const at = Date.parse(body.details?.nextEligibleAt || "");
    return { done: true, kind: "bad", html: `This wallet already had its faucet grant in the last 24 hours.${Number.isFinite(at) ? ` Next claim from ${esc(when(at))}.` : ""}` };
  }
  if (/spend/i.test(reason) || /finalized spend/i.test(String(body.error || ""))) return { done: true, kind: "bad", html: "The faucet pays again only after this wallet's previous grant was spent on inference from an independent miner." };
  return { done: true, kind: "bad", html: `The faucet refused the claim: ${esc(body.error || reason || `HTTP ${r.status}`)}` };
}
let faucetLoop = null;
function stopFaucet(note) {
  if (!faucetLoop) return;
  clearTimeout(faucetLoop.timer);
  try { faucetLoop.pair.lock(); } catch { /* locked */ }
  faucetLoop = null;
  $("#fcStop").hidden = true;
  $("#fcGo").disabled = false;
  if (note) faucetResult("wait", note);
}
function faucetResult(kind, html) {
  const r = $("#fcResult");
  r.className = `result ${kind}`;
  r.innerHTML = html;
  r.hidden = false;
}
async function faucetStep() {
  const loop = faucetLoop;
  if (!loop) return;
  loop.tries++;
  let out;
  try {
    out = await claimOnce(loop.pair);
  } catch (e) {
    out = { done: true, kind: "bad", html: `Could not claim: ${esc(e instanceof Error ? e.message : e)}` };
  }
  if (faucetLoop !== loop) return;
  if (out.done || POPUP) {
    // a popup closes at any moment, so it makes one attempt; the page keeps going until there is an answer
    faucetResult(out.kind, out.html + (!out.done && POPUP ? " Open the wallet in a tab (⤢) to keep trying automatically." : ""));
    stopFaucet(null);
    if (out.kind === "ok") setTimeout(() => refresh(), 15_000);
    return;
  }
  const next = Date.now() + out.retryInMs + Math.random() * 15_000;
  faucetResult("wait", `${out.html} Trying again at ${esc(when(next))} (attempt ${loop.tries + 1}). Keep this tab open, or press Stop.`);
  loop.timer = setTimeout(() => void faucetStep(), next - Date.now());
}
function startFaucet() {
  if (faucetLoop) return;
  const pass = $("#fcPass").value;
  if (!pass) return toast("Enter the wallet password");
  const pair = unlockActive(pass);
  $("#fcPass").value = "";
  if (!pair) return faucetResult("bad", "Wrong wallet password. Nothing was sent.");
  faucetLoop = { pair, tries: 0, timer: null, address: pair.address };
  $("#fcGo").disabled = true;
  $("#fcStop").hidden = POPUP;
  faucetResult("wait", "Asking the faucet…");
  void faucetStep();
}

// ---------- stuck FLOP: escrow left in a compute channel this wallet opened ----------
const CHANNEL_ID_DOMAIN = stringToU8a("FLOP/COMPUTE_CHANNEL/ID");
function u64le(n) {
  const b = new Uint8Array(8);
  let v = BigInt(n);
  for (let i = 0; i < 8; i++) { b[i] = Number(v & 0xffn); v >>= 8n; }
  return b;
}
/** The channel id the runtime gives an open: blake2-256 of the domain, version 1, genesis, agent, miner and the open's nonce. */
const channelId = (agent, miner, nonce) => u8aToHex(blake2AsU8a(u8aConcat(CHANNEL_ID_DOMAIN, new Uint8Array([1]), hexToU8a(NET.genesis), decodeAddress(agent), decodeAddress(miner), u64le(nonce)), 256));
const bigOf = (v) => {
  const t = String(v ?? "").replace(/[^0-9]/g, "");
  return t ? BigInt(t) : null;
};
/** Channels this wallet opened, from the explorer's list of its transactions (opens through an offer and forced opens). */
async function openedChannels(address) {
  const r = await fetch(`${NET.explorer}/api/accounts/${address}/transactions`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(25_000) });
  if (!r.ok) throw new Error(`the explorer answered HTTP ${r.status}; try again in a minute`);
  const j = await r.json();
  const rows = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
  const out = new Map();
  for (const t of rows) {
    if (!t || t.success !== true || t.sender !== address || t.section !== "computeChannel") continue;
    const p = Array.isArray(t.params) ? t.params : [];
    let miner = null, nonce = null;
    if (/^openChannelWith(Profiled)?Offer$/.test(t.method) && p[0] && typeof p[0] === "object") { miner = p[0].miner; nonce = bigOf(p[0].nonce); }
    else if (t.method === "forceOpen") { miner = p[0]; nonce = bigOf(p[p.length - 1]); }
    else if (t.method === "openChannel") { miner = p[0]; nonce = bigOf(p[9]); }
    if (typeof miner !== "string" || nonce === null || !normAddress(miner)) continue;
    const id = channelId(address, miner, nonce);
    if (!out.has(id)) out.set(id, { id, miner, at: Number(t.timestamp) || 0 });
  }
  return [...out.values()];
}
const stuck = { list: [], checking: false };
async function checkStuck() {
  const w = activeWallet();
  if (!w || stuck.checking) return;
  stuck.checking = true;
  $("#stCheck").disabled = true;
  $("#stResult").hidden = true;
  $("#stList").innerHTML = `<p class="note">Reading this wallet's channels…</p>`;
  try {
    const api = await connect();
    const opened = await openedChannels(w.address);
    const head = await api.rpc.chain.getFinalizedHead();
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    const block = header.number.toBigInt();
    const ackWindow = BigInt(api.consts.computeChannel?.ackWindow?.toString() ?? "600");
    const rows = opened.length ? await at.query.computeChannel.channels.multi(opened.map((c) => c.id)) : [];
    stuck.list = [];
    rows.forEach((raw, n) => {
      if (!raw.isSome) return;
      const c = raw.unwrap();
      if (c.agent.toString() !== w.address) return;
      const state = c.state.type;
      const escrow = c.escrow.toBigInt();
      let action = null, deadline = null;
      if (state === "Open") {
        deadline = c.openedAt.toBigInt() + c.sla.maxDuration.toBigInt();
        if (block > deadline) action = "timeout";
      } else if (state === "PendingAck") {
        let d = null;
        try {
          const inner = c.state.asPendingAck;
          const v = inner?.ackDeadline ?? inner;
          if (v !== undefined && /^\d+$/.test(String(v))) d = BigInt(String(v));
        } catch { /* no deadline in this runtime's state */ }
        deadline = d ?? c.openedAt.toBigInt() + ackWindow;
        if (block > deadline) action = "expireForceOpen";
      } else return;
      stuck.list.push({ ...opened[n], state, escrow, action, wait: action ? 0n : deadline - block + 1n });
    });
    const ready = stuck.list.filter((c) => c.action);
    $("#stList").innerHTML = !stuck.list.length ? `<p class="note">No FLOP is held in a channel of this wallet (checked ${opened.length} channel${opened.length === 1 ? "" : "s"}).</p>`
      : stuck.list.map((c) => `<div class="ch${c.action ? " go" : ""}"><b>${esc(fmt(c.escrow))} FLOP</b><span class="s">${c.action ? "past its deadline · can be taken back now" : `channel still running · about ${Math.max(1, Math.ceil(Number(c.wait) * 1.5 / 60))} min left`}</span><code>${esc(short(c.id))}</code></div>`).join("");
    $("#stSendRow").hidden = !ready.length;
    $("#stGo").textContent = ready.length > 1 ? `Take back ${ready.length} channels` : "Take back";
  } catch (e) {
    $("#stList").innerHTML = `<p class="note warn">Could not read the channels: ${esc(e instanceof Error ? e.message : e)}</p>`;
  } finally {
    stuck.checking = false;
    $("#stCheck").disabled = false;
  }
}
async function takeBack() {
  const ready = stuck.list.filter((c) => c.action);
  if (!ready.length) return;
  const pass = $("#stPass").value;
  if (!pass) return toast("Enter the wallet password");
  const pair = unlockActive(pass);
  $("#stPass").value = "";
  const res = $("#stResult");
  const say = (kind, html) => { res.className = `result ${kind}`; res.innerHTML = html; res.hidden = false; };
  if (!pair) return say("bad", "Wrong wallet password. Nothing was sent.");
  $("#stGo").disabled = true;
  const lines = [];
  try {
    const api = await connect();
    for (const c of ready) {
      say("wait", `${lines.join("<br>")}${lines.length ? "<br>" : ""}Taking back ${esc(fmt(c.escrow))} FLOP… keep this page open.`);
      const tx = c.action === "timeout" ? api.tx.computeChannel.timeout(c.id) : api.tx.computeChannel.expireForceOpen(c.id);
      try {
        const r = await submit(api, tx, pair);
        lines.push(r.kind === "done" ? `✓ ${esc(fmt(c.escrow))} FLOP back in the wallet. ${txLink(r.hash)}` : r.kind === "failed" ? `✗ ${esc(fmt(c.escrow))} FLOP: refused (${esc(r.why)}). ${txLink(r.hash)}` : `? ${esc(fmt(c.escrow))} FLOP: no final answer yet. ${txLink(r.hash)}`);
      } catch (e) {
        lines.push(`✗ ${esc(fmt(c.escrow))} FLOP: ${esc(e instanceof Error ? e.message : e)}`);
      }
    }
    say(lines.every((l) => l.startsWith("✓")) ? "ok" : "bad", lines.join("<br>"));
  } catch (e) {
    say("bad", `Could not send: ${esc(e instanceof Error ? e.message : e)}`);
  } finally {
    try { pair.lock(); } catch { /* locked */ }
    $("#stGo").disabled = false;
    refresh();
    setTimeout(() => void checkStuck(), 3000);
  }
}

// ---------- wiring ----------
$("#emptyAdd").onclick = () => showImport(true);
$("#emptyCreate").onclick = () => {
  if (POPUP) return openPage("#create");
  showImport(true);
  selectTab("create");
};
$("#crGen").onclick = () => showPhrase();
$("#crRegen").onclick = () => showPhrase();
$("#crSaved").onchange = () => updateCreate();
$("#crGo").onclick = () => createWallet();
$("#crCopy").onclick = () => navigator.clipboard?.writeText(draftPhrase || "").then(() => toast("Phrase copied · clear your clipboard after writing it down"));
$("#fcGo").onclick = () => startFaucet();
$("#fcStop").onclick = () => stopFaucet("Stopped. Nothing more will be asked.");
$("#stCheck").onclick = () => checkStuck();
$("#stGo").onclick = () => takeBack();
$("#addBtn").onclick = () => showImport(true);
$("#imCancel").onclick = () => showImport(false);
$("#imFileGo").onclick = () => importFile();
$("#imSecretGo").onclick = () => importSecret();
$("#imWatchGo").onclick = () => importWatch();
function selectTab(name) {
  for (const x of document.querySelectorAll(".tab")) x.classList.toggle("on", x.dataset.tab === name);
  for (const pane of document.querySelectorAll("[data-pane]")) pane.hidden = pane.dataset.pane !== name;
  $("#imErr").hidden = true;
}
for (const t of document.querySelectorAll(".tab")) t.onclick = () => selectTab(t.dataset.tab);
$("#walletPick").onchange = async (e) => {
  stopFaucet(null);
  $("#fcResult").hidden = true;
  stuck.list = [];
  $("#stList").innerHTML = "";
  $("#stSendRow").hidden = true;
  $("#stResult").hidden = true;
  state.active = e.target.value;
  state.pending = null;
  $("#result").hidden = true;
  await saveWallets();
  render();
  refresh();
};
$("#refresh").onclick = () => refresh();
$("#openTab").onclick = () => openPage();
$("#manageBtn").onclick = () => openPage();
$("#copyAddr").onclick = () => navigator.clipboard?.writeText(state.active || "").then(() => toast("Address copied"));
$("#review").onclick = () => review();
$("#maxBtn").onclick = () => useMax();
$("#sendBtn").onclick = () => send();
$("#cancelBtn").onclick = () => { state.pending = null; $("#pass").value = ""; render(); };
for (const id of ["#to", "#amount"]) $(id).oninput = () => { if (state.pending) { state.pending = null; render(); } };
$("#exportBtn").onclick = () => {
  const w = activeWallet();
  if (!w || !w.json) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(w.json, null, 2)], { type: "application/json" }));
  a.download = `flop-wallet-${w.address.slice(0, 8)}-backup.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast("Backup file downloaded (still locked with the wallet password)");
};
$("#removeBtn").onclick = async () => {
  const w = activeWallet();
  if (!w) return;
  if (!confirm(w.watch ? `Stop watching address ${short(w.address)}?` : `Remove wallet ${short(w.address)} from the extension?\n\nIts key will be deleted from this browser. If you have no other backup of this wallet, you will LOSE it. Press "⬇ Back up wallet" first if you are not sure.`)) return;
  stopFaucet(null);
  state.wallets = state.wallets.filter((x) => x.address !== w.address);
  state.active = state.wallets[0]?.address || null;
  state.pending = null;
  await saveWallets();
  render();
  refresh();
};

(async () => {
  await cryptoWaitReady();
  state.wallets = await store.get("wallets", []);
  state.active = await store.get("active", null);
  if (!state.wallets.find((w) => w.address === state.active)) state.active = state.wallets[0]?.address || null;
  // the first run (and "＋ Add wallet" from the popup) lands here with #import, "Create" from the popup with #create
  if (!POPUP && (location.hash === "#import" || location.hash === "#create")) {
    const create = location.hash === "#create" || !state.wallets.length;
    history.replaceState(null, "", location.pathname);
    showImport(true);
    selectTab(create ? "create" : "file");
  }
  render();
  connect().then(() => refresh()).catch(() => render());
  // numbers move while the page is open (a session settles, a faucet grant arrives)
  setInterval(() => { if (!document.hidden && state.active && !state.sending) refresh(); }, 45_000);
})();
