/**
 * The wallet control for the header and the drawer. Disconnected, it is "Connect wallet": with several wallets
 * installed it opens a picker first, and with none it says so and names the wallets to install. Connected, the header
 * shows the short address with the SOL and USDC balances the server reads from mainnet, and a copy button and
 * disconnect under it. Both read the app's one wallet state (web/src/wallet), so connecting in the drawer updates the
 * header and the other way round.
 */
import { useEffect, useRef, useState } from "react";
import { Check, Copy, LogOut, Wallet } from "lucide-react";
import { shortId } from "../../../src/core/format";
import { useResource } from "../useResource";
import { useWallet } from "../wallet";
import { fetchBalances } from "../wallet/balances";
import type { Balances } from "../../../src/core/solana";
import { solText, usdcText } from "../wallet/amounts";

const INSTALLS: readonly (readonly [string, string])[] = [
  ["Phantom", "https://phantom.app/download"],
  ["Solflare", "https://solflare.com"],
  ["Backpack", "https://backpack.app"],
];

/** A small panel under its trigger: open and shut by the trigger, shut by a click elsewhere or Escape. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, toggle: () => setOpen((o) => !o), shut: () => setOpen(false), ref };
}

/** The wallet's icon when it gave one, and the same outline wallet otherwise. */
function WalletIcon({ icon, size = 16 }: { readonly icon: string | null; readonly size?: number }) {
  return icon === null ? <Wallet size={size} aria-hidden="true" /> : <img src={icon} width={size} height={size} alt="" />;
}

/** A copy button that says it copied for a moment. */
function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <button
      type="button"
      className="cx-copy"
      aria-label={copied ? "Copied" : label}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
    >
      {copied ? <Check size={14} strokeWidth={2.4} /> : <Copy size={14} />}
    </button>
  );
}

/**
 * "Connect wallet" for a browser with no wallet connected: it connects at once when one is installed, opens a picker
 * when several are, and explains when none is. `className` styles the trigger to its surroundings.
 */
export function WalletConnect({
  className = "wb-btn",
  label = "Connect wallet",
  quiet = false,
}: {
  readonly className?: string;
  readonly label?: string;
  readonly quiet?: boolean;
}) {
  const wallet = useWallet();
  const popover = usePopover();
  const wallets = wallet.status === "no_wallet" ? [] : wallet.wallets;
  const waiting = wallet.status === "connecting" ? `Waiting for ${wallet.name}…` : null;

  const pick = (name?: string) => {
    popover.shut();
    void wallet.connect(name);
  };
  return (
    <div className="wb" ref={popover.ref}>
      <button
        type="button"
        className={quiet ? `${className} wb-quiet` : className}
        data-open={popover.open}
        aria-expanded={popover.open}
        disabled={waiting !== null}
        onClick={() => (wallets.length > 1 || wallets.length === 0 ? popover.toggle() : pick())}
      >
        <WalletIcon icon={null} />
        {waiting ?? label}
      </button>
      {popover.open && wallets.length === 0 && (
        <div className="wb-pop" role="dialog" aria-label="No wallet found">
          <p className="wb-note">No Solana wallet is installed in this browser. Install one, then connect it here.</p>
          <div className="wb-links">
            {INSTALLS.map(([name, url]) => (
              <a key={name} href={url} target="_blank" rel="noreferrer">{name}</a>
            ))}
          </div>
        </div>
      )}
      {popover.open && wallets.length > 1 && (
        <div className="wb-pop" role="dialog" aria-label="Choose a wallet">
          {wallets.map((w) => (
            <button key={w.name} type="button" className="wb-row" onClick={() => pick(w.name)}>
              <WalletIcon icon={w.icon} size={20} />
              {w.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The connected wallet as the header shows it: the short address with its balances, and a copy button and disconnect under it. */
export function WalletButton({ quiet = false }: { readonly quiet?: boolean } = {}) {
  const wallet = useWallet();
  const popover = usePopover();
  const address = wallet.status === "connected" ? wallet.account.address : null;
  const balances = useResource<Balances | null>(() => (address === null ? Promise.resolve(null) : fetchBalances(address)), [address]);
  if (wallet.status !== "connected" || address === null) return <WalletConnect quiet={quiet} />;
  const held =
    balances.status === "ready" && balances.data !== null
      ? `${solText(BigInt(balances.data.lamports))} · ${usdcText(BigInt(balances.data.usdc))}`
      : balances.status === "error"
        ? "Balances unavailable"
        : "Reading balances…";
  const disconnect = () => {
    popover.shut();
    void wallet.disconnect();
  };
  return (
    <div className="wb" ref={popover.ref}>
      <button
        type="button"
        className="wb-btn"
        data-open={popover.open}
        aria-expanded={popover.open}
        title={`${wallet.wallet.name}: ${address}`}
        onClick={popover.toggle}
      >
        <WalletIcon icon={wallet.wallet.icon} />
        <span>{shortId(address)}</span>
        <span className="wb-bal">{held}</span>
      </button>
      {popover.open && (
        <div className="wb-pop" role="dialog" aria-label="Wallet">
          <div className="wb-addr">
            <code>{address}</code>
            <CopyButton text={address} label="Copy address" />
          </div>
          {balances.status === "error" && (
            <p className="wb-note">
              Balances unavailable.
              <button type="button" className="wb-link" onClick={balances.retry}>Retry</button>
            </p>
          )}
          <button type="button" className="wb-row" onClick={disconnect}>
            <LogOut size={16} aria-hidden="true" />
            Disconnect {wallet.wallet.name}
          </button>
        </div>
      )}
    </div>
  );
}
