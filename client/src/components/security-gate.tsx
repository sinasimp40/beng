import { useQuery } from "@tanstack/react-query";
import { getAuthHeaders } from "@/lib/queryClient";
import { useLocation } from "wouter";
import { ShieldAlert, LockKeyhole, Sparkles } from "lucide-react";

interface BlockStatus { blocked: boolean; expiresAt?: string; reason?: string }

export function SecurityBlockedPage() {
  return <main className="fixed inset-0 z-[100] isolate grid min-h-screen place-items-center overflow-hidden bg-[#080b14] p-5 text-white">
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
      <div className="absolute -left-32 -top-36 h-[28rem] w-[28rem] rounded-full bg-violet-600/20 blur-[110px]" />
      <div className="absolute -bottom-40 -right-28 h-[30rem] w-[30rem] rounded-full bg-cyan-500/15 blur-[120px]" />
      <div className="absolute inset-0 opacity-[0.12] [background-image:linear-gradient(rgba(255,255,255,.12)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.12)_1px,transparent_1px)] [background-size:56px_56px] [mask-image:radial-gradient(ellipse_at_center,black,transparent_78%)]" />
    </div>
    <section className="relative w-full max-w-xl overflow-hidden rounded-[28px] border border-white/10 bg-[#101522]/90 p-8 text-center shadow-[0_28px_100px_rgba(0,0,0,.55)] backdrop-blur-xl sm:p-12">
      <div className="absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-violet-300/70 to-transparent" />
      <div className="mx-auto mb-7 flex h-20 w-20 items-center justify-center rounded-[26px] border border-violet-300/20 bg-gradient-to-br from-violet-500/20 to-cyan-400/10 shadow-[0_0_55px_rgba(139,92,246,.18)]">
        <div className="relative flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-violet-400 to-indigo-500 shadow-lg shadow-violet-900/40">
          <LockKeyhole className="h-5 w-5 text-white" />
          <Sparkles className="absolute -right-2 -top-2 h-4 w-4 text-cyan-200" />
        </div>
      </div>
      <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 text-[11px] font-medium uppercase tracking-[0.2em] text-slate-300">
        <ShieldAlert className="h-3.5 w-3.5 text-violet-300" /> Temporary access pause
      </div>
      <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Please come back later</h1>
      <p className="mx-auto mt-4 max-w-md text-sm leading-6 text-slate-300 sm:text-base">We can’t provide access to the store from this connection right now. Please wait a little while and try again later.</p>
      <div className="mx-auto mt-8 flex max-w-sm items-center gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.035] p-4 text-left">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/[0.06]"><ShieldAlert className="h-5 w-5 text-slate-300" /></span>
        <p className="text-xs leading-5 text-slate-400">If you believe this is a mistake, please contact our support team for help.</p>
      </div>
      <div className="mt-8 flex items-center justify-center gap-2 text-[11px] tracking-wide text-slate-500"><span className="h-1.5 w-1.5 rounded-full bg-violet-400 shadow-[0_0_10px_rgba(167,139,250,.8)]" /> BuyBit · Store access protection</div>
    </section>
  </main>;
}

export function SecurityGate({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { data } = useQuery<BlockStatus>({
    queryKey: ["/api/security/status"],
    queryFn: async () => {
      const response = await fetch("/api/security/status", { credentials: "include", headers: getAuthHeaders(), cache: "no-store" });
      if (!response.ok) throw new Error("Could not check access status");
      return response.json() as Promise<BlockStatus>;
    },
    refetchInterval: 3000,
    staleTime: 0,
    retry: 1,
  });
  // Keep admin recovery accessible. APIs continue to enforce blocks for customers.
  if (!data?.blocked || location === "/admin") return <>{children}</>;
  return <SecurityBlockedPage />;
}
