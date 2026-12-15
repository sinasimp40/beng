import { useQuery } from "@tanstack/react-query";
import { getAuthHeaders } from "@/lib/queryClient";
import { useLocation } from "wouter";
import { useShopSettings } from "@/hooks/use-shop-settings";

interface BlockStatus { blocked: boolean; supportTelegram?: string }
interface SecuritySettingsPreview { supportTelegram?: string }

export function SecurityBlockedPage({ supportTelegram = "" }: { supportTelegram?: string } = {}) {
  const { shopName, shopLogo } = useShopSettings();
  return <main className="fixed inset-0 z-[100] grid min-h-screen place-items-center overflow-y-auto bg-background px-5 py-10 text-foreground">
    <section className="w-full max-w-lg rounded-xl border border-border bg-card px-7 py-9 shadow-lg sm:px-12 sm:py-12">
      <div className="mb-8 flex min-h-10 items-center justify-center gap-3">
        {shopLogo && <img src={shopLogo} alt="" className="max-h-10 max-w-36 object-contain" />}
        {shopName && <span className="text-sm font-semibold tracking-wide">{shopName}</span>}
      </div>
      <div className="mx-auto mb-6 h-1 w-12 rounded-full bg-primary" />
      <h1 className="text-center text-2xl font-semibold tracking-tight sm:text-3xl">This page isn’t available right now</h1>
      <p className="mx-auto mt-4 max-w-sm text-center text-sm leading-6 text-muted-foreground">Please try again later.</p>
      <div className="mt-8 border-t border-border pt-5 text-center text-xs text-muted-foreground">
        {supportTelegram ? <>Need help? <a className="font-medium text-primary underline underline-offset-4" href={supportTelegram} target="_blank" rel="noopener noreferrer">Contact us on Telegram</a>.</> : <>If you need help, please contact support.</>}
      </div>
    </section>
  </main>;
}

export function SecurityPagePreview() {
  const { data } = useQuery<SecuritySettingsPreview>({
    queryKey: ["/api/security/settings"],
    staleTime: 0,
  });
  return <SecurityBlockedPage supportTelegram={data?.supportTelegram} />;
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
  return <SecurityBlockedPage supportTelegram={data.supportTelegram} />;
}
