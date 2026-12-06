import { useState } from "react";
import type { CreditCatalog } from "@shared/credit-access";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ModelProviderMark } from "@/components/provider-artwork";

const money = (value?: number | null) => value == null ? "—" : `$${value.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
function additionalFields(value: object, excluded: string[]) {
  return Object.entries(value).filter(([key, item]) => !excluded.includes(key) && item !== null && item !== undefined)
    .map(([key, item]) => [key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " "), typeof item === "object" ? JSON.stringify(item) : String(item)] as const);
}

export function CreditModelCatalog({ catalog, loading, error, stale = false }: { catalog?: CreditCatalog; loading: boolean; error: boolean; stale?: boolean }) {
  const [family, setFamily] = useState<"claude" | "gpt">("claude");
  return <Card>
    <CardHeader>
      <CardTitle>Credit access · Models &amp; usage pricing</CardTitle>
      <p className="text-sm text-muted-foreground">USD credit is deducted at the rates below per 1 million tokens. These are usage rates, separate from BuyBit product purchase prices.</p>
      <div className="flex gap-2">{(["claude", "gpt"] as const).map(id => <Button key={id} size="sm" variant={family === id ? "default" : "outline"} onClick={() => setFamily(id)}>{id === "claude" ? "Claude" : "GPT / Codex"}</Button>)}</div>
    </CardHeader>
    <CardContent>
      {loading ? <p role="status" className="text-sm text-muted-foreground">Loading credit models…</p> : error && !catalog ? <p className="text-sm text-muted-foreground">Credit model pricing is temporarily unavailable.</p> : catalog ? <>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"><span>{catalog.stale || stale ? "Showing the last known pricing while the live catalog reconnects." : "Live pricing"}</span>{catalog.fetched_at && <span>Updated {new Date(catalog.fetched_at).toLocaleString()}</span>}</div>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {catalog.models[family].map(model => {
            const extras = additionalFields(model, ["id", "input", "output", "cache_read", "cache_write", "cache_write_1h", "context", "max_output", "long"]);
            const longExtras = model.long ? additionalFields(model.long, ["above", "input", "output", "cache_read"]) : [];
            return <div key={model.id} className="min-w-0 rounded-lg border p-4">
              <div className="flex min-w-0 items-center gap-3"><ModelProviderMark model={model.id} /><code className="min-w-0 break-all text-xs font-medium">{model.id}</code></div>
              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">{[["Input", money(model.input)], ["Output", money(model.output)], ["Cache write · 5m", money(model.cache_write)], ["Cache read", money(model.cache_read)], ...(model.cache_write_1h != null ? [["Cache write · 1h", money(model.cache_write_1h)]] : []), ["Context", model.context.toLocaleString("en-US")], ...(model.max_output ? [["Max output", model.max_output.toLocaleString("en-US")]] : [])].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-words font-medium tabular-nums">{value}</dd></div>)}</dl>
              {model.long && <p className="mt-3 text-xs leading-5 text-muted-foreground">Above {model.long.above.toLocaleString("en-US")} input tokens: {money(model.long.input)} input, {money(model.long.output)} output, {money(model.long.cache_read)} cache read per 1M tokens.{longExtras.map(([label, value]) => ` ${label}: ${value}.`)}</p>}
              {extras.length > 0 && <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t pt-3 text-xs">{extras.map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-muted-foreground">{label}</dt><dd className="mt-1 break-all font-medium">{value}</dd></div>)}</dl>}
            </div>;
          })}
        </div>
        {catalog.plans.length > 0 && <div className="mt-6 space-y-2"><h3 className="text-sm font-semibold">Credit access plans</h3>{catalog.plans.map(plan => {
          const extras = additionalFields(plan, ["id", "family", "usd", "days", "source"]);
          return <div key={plan.id} className="flex flex-wrap items-start justify-between gap-2 border-t py-2 text-sm"><div className="min-w-0"><p className="break-all font-medium">{plan.id}</p>{extras.length > 0 && <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">{extras.map(([label, value]) => `${label}: ${value}`).join(" · ")}</p>}</div><p className="shrink-0 text-right text-xs text-muted-foreground">{plan.family.toUpperCase()} · ${plan.usd.toFixed(2)} · {plan.days} days</p></div>;
        })}</div>}
      </> : null}
    </CardContent>
  </Card>;
}
