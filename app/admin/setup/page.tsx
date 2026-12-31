"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { KeyRound, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function AdminSetupPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/admin/status", { cache: "no-store" })
      .then((response) => response.json())
      .then((data: { configured?: boolean }) => {
        if (!active) return;
        setConfigured(Boolean(data.configured));
        setChecking(false);
      })
      .catch(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (password.length < 10) {
      setError("Use at least 10 characters for the owner password.");
      return;
    }
    if (password !== confirm) {
      setError("The two passwords do not match.");
      return;
    }
    setLoading(true);
    try {
      const response = await fetch("/api/admin/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        throw new Error(data?.error?.message ?? "Could not complete setup.");
      }
      router.replace("/admin");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not complete setup.");
    } finally {
      setLoading(false);
    }
  }

  if (checking) {
    return (
      <div className="mx-auto flex min-h-[70vh] w-full max-w-sm items-center px-4">
        <p className="text-sm text-ink-muted">Checking setup status...</p>
      </div>
    );
  }

  if (configured) {
    return (
      <div className="mx-auto flex min-h-[70vh] w-full max-w-sm items-center px-4">
        <div className="w-full rounded-2xl border border-line bg-surface p-6 shadow-card">
          <span className="mb-4 grid size-11 place-items-center rounded-xl bg-accent-50 text-accent-600">
            <ShieldCheck className="size-5" />
          </span>
          <h1 className="text-[19px] font-bold tracking-[-0.01em] text-ink">Admin is already set up</h1>
          <p className="mt-1 text-[13px] leading-relaxed text-ink-muted">
            The owner password has already been created. Sign in with it instead.
          </p>
          <Link href="/admin/login" className="mt-5 inline-flex text-sm font-medium text-accent-700 hover:underline">
            Go to sign in
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-sm items-center px-4">
      <form onSubmit={(event) => void submit(event)} className="w-full rounded-2xl border border-line bg-surface p-6 shadow-card">
        <span className="mb-4 grid size-11 place-items-center rounded-xl bg-accent-50 text-accent-600">
          <ShieldCheck className="size-5" />
        </span>
        <h1 className="text-[19px] font-bold tracking-[-0.01em] text-ink">Create your owner password</h1>
        <p className="mt-1 text-[13px] leading-relaxed text-ink-muted">
          This one-time setup protects the private dashboard. Missing signing and encryption secrets are
          generated automatically on this machine; you do not need to invent them.
        </p>

        <label className="mt-5 block text-[12px] font-medium text-ink-muted" htmlFor="new-password">
          Password (at least 10 characters)
        </label>
        <div className="relative mt-1.5">
          <KeyRound className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-faint" />
          <input
            id="new-password"
            type="password"
            autoFocus
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="h-10 w-full rounded-xl border border-line-strong bg-surface pr-3 pl-9 text-sm text-ink outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100"
            required
          />
        </div>

        <label className="mt-4 block text-[12px] font-medium text-ink-muted" htmlFor="confirm-password">
          Confirm password
        </label>
        <input
          id="confirm-password"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          className="mt-1.5 h-10 w-full rounded-xl border border-line-strong bg-surface px-3 text-sm text-ink outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100"
          required
        />

        {error ? <p className="mt-3 text-[12px] text-danger-600">{error}</p> : null}

        <Button
          type="submit"
          variant="primary"
          size="md"
          className="mt-5 w-full"
          loading={loading}
          disabled={loading || password.length < 10 || confirm.length === 0}
        >
          Save password and open dashboard
        </Button>
      </form>
    </div>
  );
}
