import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { MarketingCampaign, MarketingRecipient, ProductWithVariants } from "@shared/schema";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { AdminPagination } from "@/components/admin/admin-pagination";
import { Eye, Loader2, Mail, Maximize, Megaphone, Monitor, Pause, Pencil, Play, Plus, RefreshCw, Save, Send, Smartphone, Square, Tablet, Trash2, Users, X } from "lucide-react";
import { naturalProductCompare } from "@shared/product-sort";

type CampaignForm = {
  mode: "products" | "custom";
  name: string;
  subject: string;
  htmlContent: string;
  productIds: string[];
  targetStatuses: string[];
  sendDelaySeconds: string;
  dailyLimit: string;
  consentAcknowledged: boolean;
};

const statuses = [
  ["completed", "Completed orders"],
  ["pending", "Pending orders"],
  ["confirming", "Confirming orders"],
  ["fulfilling", "Fulfilling orders"],
  ["creating", "Creating orders"],
  ["failed", "Failed orders"],
  ["fulfillment_failed", "Fulfillment failed"],
  ["refunded", "Refunded orders"],
] as const;

const blankForm: CampaignForm = {
  mode: "products",
  name: "",
  subject: "New products from {{shopName}}",
  htmlContent: `<div style="margin:0;padding:28px 12px;background:#edf4f3;font-family:Arial,sans-serif;color:#17212b">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;border-collapse:separate">
    <tr><td style="padding:0 6px 18px"><span style="font-size:22px;font-weight:800;letter-spacing:-.5px;color:#0f766e">{{shopName}}</span><span style="float:right;padding-top:6px;font-size:11px;letter-spacing:1.8px;color:#667c7a">PRODUCT UPDATES</span></td></tr>
    <tr><td style="padding:32px 28px;border-radius:20px 20px 0 0;background:#0b3735;color:#ffffff">
      <span style="display:inline-block;padding:6px 10px;border:1px solid #39736e;border-radius:7px;font-size:11px;font-weight:700;letter-spacing:1.6px;color:#9ce9d9">PICKED FOR YOU</span>
      <h1 style="margin:18px 0 12px;font-size:32px;line-height:39px;letter-spacing:-1px;color:#ffffff">Something new.<br />Your next favorite.</h1>
      <p style="margin:0;max-width:480px;font-size:15px;line-height:24px;color:#c4ded9">Explore the latest products selected by {{shopName}}. Find your next upgrade below.</p>
    </td></tr>
    <tr><td style="padding:26px 20px 12px;background:#f8fbfa;border:1px solid #dbe5e3;border-top:0;border-radius:0 0 20px 20px">
      <p style="margin:0 0 16px;font-size:11px;font-weight:700;letter-spacing:1.5px;color:#657b77">FEATURED PRODUCTS</p>
      {{productCards}}
      <p style="margin:8px 0 14px;text-align:center;font-size:12px;line-height:19px;color:#6b7c78">Product details, prices, and availability can change. Visit our store for the latest.</p>
    </td></tr>
    <tr><td align="center" style="padding:24px 20px 6px;font-size:12px;line-height:20px;color:#6b7c78">
      <strong style="color:#314d46">{{shopName}}</strong><br />You previously placed an order with us.
    </td></tr>
  </table>
</div>`,
  productIds: [],
  targetStatuses: ["completed"],
  sendDelaySeconds: "60",
  dailyLimit: "100",
  consentAcknowledged: false,
};

const customHtmlTemplate = `<div style="margin:0;padding:28px 12px;background:#f3f7f6;font-family:Arial,sans-serif;color:#17212b">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dbe5e3;border-radius:12px">
    <tr><td style="padding:24px 28px;border-bottom:1px solid #e5ecea"><strong style="font-size:20px;color:#0f766e">{{shopName}}</strong></td></tr>
    <tr><td style="padding:28px"><h1 style="margin:0 0 14px;font-size:26px;line-height:1.25">Your update</h1><p style="margin:0;font-size:15px;line-height:1.7;color:#52616b">Write your message here.</p></td></tr>
    <tr><td style="padding:18px 28px;border-top:1px solid #e5ecea;font-size:12px;color:#6b7280">{{shopName}}</td></tr>
  </table>
</div>`;

function parseArray(value: string): string[] {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []; } catch { return []; }
}

function formFromCampaign(campaign: MarketingCampaign): CampaignForm {
  const productIds = parseArray(campaign.productIds);
  return {
    mode: productIds.length ? "products" : "custom",
    name: campaign.name,
    subject: campaign.subject,
    htmlContent: productIds.length ? campaign.htmlContent.replace(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi, (anchor, contents: string) => {
      const href = anchor.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const destination = href?.[1] ?? href?.[2] ?? href?.[3] ?? "";
      const label = contents.replace(/<[^>]*>/g, "");
      return /unsubscribe/i.test(destination) || /unsubscribe/i.test(label) ? "" : anchor;
    }) : campaign.htmlContent,
    productIds,
    targetStatuses: parseArray(campaign.targetStatuses),
    sendDelaySeconds: String(campaign.sendDelaySeconds),
    dailyLimit: String(campaign.dailyLimit),
    consentAcknowledged: campaign.consentAcknowledged === 1,
  };
}

function statusLabel(status: string): string {
  return statuses.find(([value]) => value === status)?.[1] || status;
}

type PreviewSize = 390 | 768 | 1280;
type EmailPreviewContent = { subject: string; html: string };

function PreviewSizeControls({ width, onWidthChange, onFullScreen }: { width: number; onWidthChange: (value: number) => void; onFullScreen?: () => void }) {
  const [widthInput, setWidthInput] = useState(String(width));
  const presets: { label: string; width: PreviewSize; icon: typeof Monitor }[] = [
    { label: "Desktop", width: 1280, icon: Monitor },
    { label: "Tablet", width: 768, icon: Tablet },
    { label: "Mobile", width: 390, icon: Smartphone },
  ];
  useEffect(() => setWidthInput(String(width)), [width]);

  const commitWidth = () => {
    const parsedWidth = Number(widthInput);
    const nextWidth = Number.isFinite(parsedWidth) && parsedWidth > 0
      ? Math.max(320, Math.min(1440, Math.round(parsedWidth)))
      : width;
    setWidthInput(String(nextWidth));
    if (nextWidth !== width) onWidthChange(nextWidth);
  };

  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-2.5 shadow-sm">
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="px-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Responsive viewport</span>
      <div className="inline-flex w-fit rounded-lg bg-muted/70 p-1" role="group" aria-label="Preview device size">
        {presets.map(({ label, width: presetWidth, icon: Icon }) => <Button key={label} type="button" size="sm" variant={width === presetWidth ? "default" : "ghost"} aria-label={`${label} preview, ${presetWidth} pixels`} aria-pressed={width === presetWidth} title={`${label} preview (${presetWidth}px)`} onClick={() => onWidthChange(presetWidth)} className="h-8 gap-1.5 px-2.5 text-xs"><Icon className="h-3.5 w-3.5" /><span>{label}</span></Button>)}
      </div>
    </div>
    <div className="flex items-end gap-2">
      <label className="grid gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        Width
        <span className="flex h-9 items-center rounded-md border bg-background px-2 focus-within:ring-2 focus-within:ring-ring">
          <input aria-label="Preview width in pixels" type="number" min={320} max={1440} step={1} value={widthInput} onChange={event => setWidthInput(event.target.value)} onBlur={commitWidth} onKeyDown={event => event.key === "Enter" && event.currentTarget.blur()} className="w-[4.5rem] bg-transparent text-right font-mono text-sm text-foreground outline-none" />
          <span className="ml-1 text-[10px] normal-case tracking-normal">px</span>
        </span>
      </label>
      {onFullScreen && <Button type="button" size="sm" variant="outline" aria-label="Open full-screen preview" title="Open full-screen preview" onClick={onFullScreen} className="h-9 gap-2"><Maximize className="h-4 w-4" /><span className="hidden sm:inline">Full screen</span></Button>}
    </div>
  </div>;
}

function EmailPreviewFrame({ preview, width, fullScreen = false }: { preview: EmailPreviewContent; width: number; fullScreen?: boolean }) {
  return <section aria-label="Rendered email preview" className={`flex min-h-0 flex-col overflow-hidden rounded-xl border bg-background shadow-sm ${fullScreen ? "h-full" : "h-[560px]"}`}>
    <div className="flex h-10 shrink-0 items-center gap-3 border-b bg-muted/30 px-3">
      <div className="flex shrink-0 items-center gap-1.5" aria-hidden="true"><span className="h-2.5 w-2.5 rounded-full bg-red-400" /><span className="h-2.5 w-2.5 rounded-full bg-amber-400" /><span className="h-2.5 w-2.5 rounded-full bg-emerald-400" /></div>
      <div className="flex h-6 min-w-0 flex-1 items-center justify-center rounded-md border bg-background px-3 text-[11px] text-muted-foreground">
        <Mail className="mr-1.5 h-3 w-3 shrink-0" /><span className="truncate">Rendered email · isolated preview</span>
      </div>
      <span className="hidden shrink-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:inline">Sandboxed</span>
    </div>
    <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden bg-slate-100 p-3 dark:bg-slate-950 sm:p-5">
      <div className="flex h-full w-max min-w-full justify-center">
        <iframe title="Marketing email preview" srcDoc={preview.html} sandbox="" referrerPolicy="no-referrer" style={{ width, maxWidth: "none" }} className="block h-full shrink-0 border-0 bg-white shadow-lg" />
      </div>
    </div>
  </section>;
}

export function MailMarketing() {
  const { toast } = useToast();
  const [form, setForm] = useState<CampaignForm>(blankForm);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ subject: string; html: string } | null>(null);
  const [previewWidth, setPreviewWidth] = useState<number>(1280);
  const [previewFullScreen, setPreviewFullScreen] = useState(false);
  const [startTarget, setStartTarget] = useState<MarketingCampaign | null>(null);
  const [recipientPage, setRecipientPage] = useState(1);
  const [campaignPage, setCampaignPage] = useState(1);
  const [recipientEmail, setRecipientEmail] = useState("");
  const [editingRecipientId, setEditingRecipientId] = useState<string | null>(null);
  const [editingRecipientEmail, setEditingRecipientEmail] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<MarketingCampaign | null>(null);
  const pageSize = 10;

  const { data: products = [] } = useQuery<ProductWithVariants[]>({ queryKey: ["/api/products?admin=true"] });
  const { data: campaigns = [], isLoading } = useQuery<MarketingCampaign[]>({ queryKey: ["/api/admin/marketing/campaigns"], refetchInterval: 10_000 });
  const activeCampaign = campaigns.find(campaign => campaign.id === selectedCampaignId) || null;
  const campaignPages = Math.max(1, Math.ceil(campaigns.length / pageSize));
  const visibleCampaigns = useMemo(() => campaigns.slice((Math.min(campaignPage, campaignPages) - 1) * pageSize, Math.min(campaignPage, campaignPages) * pageSize), [campaigns, campaignPage, campaignPages]);
  const { data: recipientData, isLoading: recipientsLoading, isFetching: recipientsFetching, isError: recipientsError, error: recipientsQueryError, refetch: refetchRecipients } = useQuery<{ rows: MarketingRecipient[]; total: number; page?: number }>({
    queryKey: ["/api/admin/marketing/campaigns", selectedCampaignId, "recipients", recipientPage],
    enabled: Boolean(selectedCampaignId),
    refetchInterval: selectedCampaignId ? 5_000 : false,
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/marketing/campaigns/${selectedCampaignId}/recipients?page=${recipientPage}&limit=${pageSize}`);
      return response.json();
    },
  });

  useEffect(() => {
    if (campaignPage > campaignPages) setCampaignPage(campaignPages);
  }, [campaignPage, campaignPages]);

  useEffect(() => {
    if (recipientData?.page && recipientData.page !== recipientPage) setRecipientPage(recipientData.page);
  }, [recipientData?.page, recipientPage]);

  const availableProducts = useMemo(() => products
    .filter(product => product.enabled === 1 && !(["token-access", "unlimited-access"].includes(String(product.fulfillmentProvider)) && product.providerAvailable === 0))
    .sort(naturalProductCompare), [products]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const body = { ...form, sendDelaySeconds: Number(form.sendDelaySeconds), dailyLimit: Number(form.dailyLimit) };
      return apiRequest(selectedCampaignId ? "PATCH" : "POST", selectedCampaignId ? `/api/admin/marketing/campaigns/${selectedCampaignId}` : "/api/admin/marketing/campaigns", body).then(response => response.json());
    },
    onSuccess: (campaign: MarketingCampaign) => {
      setSelectedCampaignId(campaign.id);
      setForm(formFromCampaign(campaign));
      queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns"] });
      toast({ title: "Draft saved", description: "No email was sent." });
    },
    onError: (error: Error) => toast({ title: "Could not save draft", description: error.message, variant: "destructive" }),
  });

  const actionMutation = useMutation({
    mutationFn: async ({ id, action }: { id: string; action: string }) => apiRequest("POST", `/api/admin/marketing/campaigns/${id}/${action}`).then(response => response.json()),
    onSuccess: (campaign: MarketingCampaign) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns"] });
      setSelectedCampaignId(campaign.id);
      toast({ title: "Campaign updated", description: `Status: ${campaign.status}` });
    },
    onError: (error: Error) => toast({ title: "Campaign action failed", description: error.message, variant: "destructive" }),
  });

  const prepareMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("POST", `/api/admin/marketing/campaigns/${id}/prepare-recipients`).then(response => response.json()),
    onSuccess: (result: { campaign: MarketingCampaign; recipientCount: number }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns", result.campaign.id, "recipients"] });
      setSelectedCampaignId(result.campaign.id);
      toast({ title: "Recipients prepared", description: `${result.recipientCount} unique eligible recipient(s).` });
    },
    onError: (error: Error) => toast({ title: "Could not prepare recipients", description: error.message, variant: "destructive" }),
  });

  const previewMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("POST", `/api/admin/marketing/campaigns/${id}/preview`).then(response => response.json()),
    onSuccess: (result: { subject: string; html: string }) => setPreview(result),
    onError: (error: Error) => toast({ title: "Could not render preview", description: error.message, variant: "destructive" }),
  });

  const testMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("POST", `/api/admin/marketing/campaigns/${id}/test`).then(response => response.json()),
    onSuccess: (result: { sentTo: string }) => toast({ title: "Test email sent", description: `Sent only to ${result.sentTo}.` }),
    onError: (error: Error) => toast({ title: "Test email failed", description: error.message, variant: "destructive" }),
  });

  const deleteCampaignMutation = useMutation({
    mutationFn: async (id: string) => apiRequest("DELETE", `/api/admin/marketing/campaigns/${id}`).then(response => response.json()),
    onSuccess: (_result, id) => { if (selectedCampaignId === id) reset(); queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns"] }); toast({ title: "Campaign deleted", description: "Its campaign-only recipient list was deleted too." }); },
    onError: (error: Error) => toast({ title: "Could not delete campaign", description: error.message, variant: "destructive" }),
  });
  const recipientMutation = useMutation({
    mutationFn: async ({ campaignId, method, recipientId, email }: { campaignId: string; method: "POST" | "PATCH" | "DELETE"; recipientId?: string; email?: string }) => apiRequest(method, `/api/admin/marketing/campaigns/${campaignId}/recipients${recipientId ? `/${recipientId}` : ""}`, email ? { email } : undefined).then(response => response.json()),
    onSuccess: (_result, variables) => { if (selectedCampaignId === variables.campaignId) { setRecipientEmail(""); setEditingRecipientId(null); setEditingRecipientEmail(""); } queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns", variables.campaignId, "recipients"] }); queryClient.invalidateQueries({ queryKey: ["/api/admin/marketing/campaigns"] }); toast({ title: "Recipient list updated" }); },
    onError: (error: Error) => toast({ title: "Could not update recipient", description: error.message, variant: "destructive" }),
  });

  const update = <K extends keyof CampaignForm>(key: K, value: CampaignForm[K]) => { setForm(current => ({ ...current, [key]: value })); setPreview(null); };
  const changeMode = (mode: CampaignForm["mode"]) => setForm(current => ({
    ...current,
    mode,
    productIds: [],
    htmlContent: current.htmlContent === blankForm.htmlContent || current.htmlContent === customHtmlTemplate
      ? mode === "custom" ? customHtmlTemplate : blankForm.htmlContent
      : current.htmlContent,
  }));
  const toggleProduct = (id: string) => update("productIds", form.productIds.includes(id) ? form.productIds.filter(value => value !== id) : [...form.productIds, id]);
  const toggleStatus = (status: string) => update("targetStatuses", form.targetStatuses.includes(status) ? form.targetStatuses.filter(value => value !== status) : [...form.targetStatuses, status]);
  // Selecting a campaign refreshes its delivery estimate and recipient log. Draft
  // fields are only loaded when a campaign is deliberately selected, never when
  // the background campaign list refreshes during editing.
  const selectCampaign = (campaign: MarketingCampaign, keepPreview = false) => {
    setSelectedCampaignId(campaign.id);
    setForm(formFromCampaign(campaign));
    if (!keepPreview) setPreview(null);
    setRecipientPage(1);
    setRecipientEmail("");
    setEditingRecipientId(null);
    setEditingRecipientEmail("");
  };
  const loadCampaign = (campaign: MarketingCampaign) => selectCampaign(campaign);
  const reset = () => { setSelectedCampaignId(null); setForm({ ...blankForm, productIds: [], targetStatuses: [...blankForm.targetStatuses] }); setPreview(null); setRecipientPage(1); setRecipientEmail(""); setEditingRecipientId(null); setEditingRecipientEmail(""); };
  const saveBefore = async (action: "preview" | "test" | "prepare") => {
    try {
      const campaign = await saveMutation.mutateAsync();
      if (action === "preview") previewMutation.mutate(campaign.id);
      if (action === "test") testMutation.mutate(campaign.id);
      if (action === "prepare") prepareMutation.mutate(campaign.id);
    } catch {
      // The save mutation already displays the validation or server error.
    }
  };

  const editable = !activeCampaign || activeCampaign.status === "draft";
  const selectedNames = availableProducts.filter(product => form.productIds.includes(product.id)).map(product => product.name);
  const recipientEditable = Boolean(activeCampaign && ["draft", "prepared", "paused", "cancelled", "failed"].includes(activeCampaign.status));
  const recipientCampaignIsTerminal = Boolean(activeCampaign && ["cancelled", "failed"].includes(activeCampaign.status));
  const canSave = editable && (form.mode === "custom" || form.productIds.length > 0);

  return <div className="space-y-6">
    <Card className="border-amber-500/30 bg-amber-500/5">
      <CardContent className="flex gap-3 pt-6 text-sm"><Megaphone className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" /><div><p className="font-semibold">Safe email campaigns</p><p className="mt-1 text-muted-foreground">Drafts never send automatically. Product or custom HTML templates can target selected order statuses; recipients are deduplicated and sending is throttled. Test the message before starting.</p></div></CardContent>
    </Card>

    <div className="grid gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,.65fr)]">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><CardTitle className="flex items-center gap-2"><Mail className="h-5 w-5 text-primary" />Campaign editor</CardTitle><p className="mt-1 text-sm text-muted-foreground">Create a draft, preview it, and prepare recipients before sending.</p></div><Button variant="outline" onClick={reset} className="gap-2"><RefreshCw className="h-4 w-4" />New draft</Button></CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="marketing-name">Campaign name</Label><Input id="marketing-name" value={form.name} onChange={event => update("name", event.target.value)} placeholder="December product update" disabled={!editable} /></div><div className="space-y-2"><Label htmlFor="marketing-subject">Email subject</Label><Input id="marketing-subject" value={form.subject} onChange={event => update("subject", event.target.value)} placeholder="New products from {{shopName}}" disabled={!editable} /></div></div>
          <div className="space-y-2"><Label>Campaign type</Label><div className="inline-flex rounded-md border p-1" role="group" aria-label="Campaign type"><Button type="button" size="sm" variant={form.mode === "products" ? "default" : "ghost"} onClick={() => changeMode("products")} disabled={!editable}>Product campaign</Button><Button type="button" size="sm" variant={form.mode === "custom" ? "default" : "ghost"} onClick={() => changeMode("custom")} disabled={!editable}>Custom HTML</Button></div><p className="text-xs text-muted-foreground">{form.mode === "custom" ? "Send your own HTML and CSS to customers with selected order statuses. No product is required." : "Promote selected active products to customers with selected order statuses."}</p></div>
          {form.mode === "products" && <div className="space-y-2"><Label>Products to promote</Label><div className="grid max-h-64 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">{availableProducts.length === 0 ? <p className="col-span-full py-5 text-sm text-muted-foreground">No enabled products are currently available.</p> : availableProducts.map(product => <label key={product.id} className={`flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border p-3 transition-colors ${form.productIds.includes(product.id) ? "border-primary/50 bg-primary/5" : "border-border hover:bg-muted/30"}`}><Checkbox checked={form.productIds.includes(product.id)} onCheckedChange={() => toggleProduct(product.id)} disabled={!editable} /><span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted text-lg font-bold text-primary">{product.imageUrl ? <img src={product.imageUrl} alt="" className="h-full w-full object-cover" loading="lazy" /> : product.name.trim().charAt(0).toUpperCase()}</span><span className="min-w-0"><span className="block break-words text-sm font-medium leading-5">{product.name}</span><span className="mt-1 block text-xs text-muted-foreground">${Number(product.price).toFixed(2)} · stock {product.stock.toLocaleString()}</span></span></label>)}</div><p className="text-xs text-muted-foreground">{selectedNames.length ? `${selectedNames.length} selected` : "Select at least one active product."}</p></div>}
          <div className="space-y-2"><Label>Customers from these order statuses</Label><div className="grid gap-2 sm:grid-cols-2">{statuses.map(([value, label]) => <label key={value} className="flex items-center gap-2 text-sm"><Checkbox checked={form.targetStatuses.includes(value)} onCheckedChange={() => toggleStatus(value)} disabled={!editable} /><span>{label}</span></label>)}</div><p className="text-xs text-muted-foreground">Completed orders are selected by default. Selecting failed or pending orders requires your permission confirmation below.</p></div>
          <div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="marketing-delay">Delay between emails</Label><Select value={form.sendDelaySeconds} onValueChange={value => update("sendDelaySeconds", value)} disabled={!editable}><SelectTrigger id="marketing-delay"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="30">30 seconds</SelectItem><SelectItem value="60">60 seconds</SelectItem><SelectItem value="120">2 minutes</SelectItem><SelectItem value="300">5 minutes</SelectItem><SelectItem value="900">15 minutes</SelectItem></SelectContent></Select></div><div className="space-y-2"><Label htmlFor="marketing-limit">Daily maximum</Label><Input id="marketing-limit" type="number" min={1} max={500} value={form.dailyLimit} onChange={event => update("dailyLimit", event.target.value)} disabled={!editable} /><p className="text-xs text-muted-foreground">Hard maximum: 500 per Manila calendar day.</p></div></div>
          <div className="space-y-2"><div className="flex flex-wrap items-center justify-between gap-2"><Label htmlFor="marketing-content">HTML email content</Label><Button type="button" size="sm" variant="outline" disabled={!editable} onClick={() => update("htmlContent", form.mode === "custom" ? customHtmlTemplate : blankForm.htmlContent)}>{form.mode === "custom" ? "Use custom starter" : "Use refreshed email design"}</Button></div><Textarea id="marketing-content" value={form.htmlContent} onChange={event => update("htmlContent", event.target.value)} className="min-h-[320px] resize-y font-mono text-xs" disabled={!editable} /><p className="text-xs text-muted-foreground">Template variables: <code>{"{{shopName}}"}</code>, <code>{"{{customerEmail}}"}</code>{form.mode === "products" && <>; products: <code>{"{{productCards}}"}</code>, <code>{"{{productName}}"}</code>, <code>{"{{productPrice}}"}</code>, <code>{"{{productDescription}}"}</code>, <code>{"{{productImage}}"}</code>, <code>{"{{productUrl}}"}</code></>}. Inline CSS and <code>&lt;style&gt;</code> are supported. JavaScript is removed because email clients block scripts.</p>{form.mode === "custom" && <p className="text-xs text-muted-foreground">Custom HTML is sent without an added footer. Include your own unsubscribe link when required.</p>}</div>
          <label className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm"><Checkbox checked={form.consentAcknowledged} onCheckedChange={value => update("consentAcknowledged", Boolean(value))} disabled={!editable} /><span>I confirm these recipients have permission to receive marketing emails. I understand that starting a campaign cannot undo emails already sent.</span></label>
          <div className="flex flex-wrap gap-2"><Button onClick={() => saveMutation.mutate()} disabled={!canSave || saveMutation.isPending} className="gap-2"><Save className="h-4 w-4" />{saveMutation.isPending ? "Saving..." : "Save draft"}</Button><Button variant="outline" onClick={() => saveBefore("preview")} disabled={!canSave || saveMutation.isPending || previewMutation.isPending} className="gap-2"><Eye className="h-4 w-4" />Preview</Button><Button variant="outline" onClick={() => saveBefore("test")} disabled={!canSave || saveMutation.isPending || testMutation.isPending} className="gap-2"><Send className="h-4 w-4" />Send test to me</Button><Button variant="secondary" onClick={() => saveBefore("prepare")} disabled={!canSave || saveMutation.isPending || prepareMutation.isPending} className="gap-2"><Users className="h-4 w-4" />Prepare recipients</Button></div>
        </CardContent>
      </Card>

      <div className="space-y-6"><Card><CardHeader><CardTitle className="text-base">Preview</CardTitle></CardHeader><CardContent>{preview ? <div className="space-y-3"><p className="rounded-md bg-muted/40 p-3 text-sm"><span className="text-muted-foreground">Subject: </span>{preview.subject}</p><PreviewSizeControls width={previewWidth} onWidthChange={setPreviewWidth} onFullScreen={() => setPreviewFullScreen(true)} /><EmailPreviewFrame preview={preview} width={previewWidth} /></div> : <div className="flex min-h-[220px] flex-col items-center justify-center text-center text-sm text-muted-foreground"><Eye className="mb-3 h-8 w-8 opacity-40" /><p>Save a draft, then preview it here.</p></div>}</CardContent></Card><Card><CardHeader><CardTitle className="text-base">Delivery estimate</CardTitle></CardHeader><CardContent className="space-y-2 text-sm"><div className="flex justify-between gap-3"><span className="text-muted-foreground">Recipients</span><span className="font-semibold">{activeCampaign?.recipientCount || 0}</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Selected statuses</span><span className="text-right font-medium">{form.targetStatuses.map(statusLabel).join(", ") || "None"}</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Minimum interval</span><span>{form.sendDelaySeconds}s</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Approx. total time</span><span>{activeCampaign?.recipientCount ? `${Math.ceil((activeCampaign.recipientCount * Number(form.sendDelaySeconds)) / 60)} min+` : "—"}</span></div></CardContent></Card></div>
    </div>

    <Dialog open={previewFullScreen} onOpenChange={setPreviewFullScreen}><DialogContent className="flex h-[96dvh] w-[98vw] max-w-none flex-col gap-3 overflow-hidden p-4 sm:rounded-md"><DialogHeader className="shrink-0 pr-10"><DialogTitle>Email preview</DialogTitle><p className="text-sm text-muted-foreground">{preview?.subject ? `Subject: ${preview.subject}` : ""}</p></DialogHeader>{preview && <><PreviewSizeControls width={previewWidth} onWidthChange={setPreviewWidth} /><div className="min-h-0 flex-1"><EmailPreviewFrame preview={preview} width={previewWidth} fullScreen /></div></>}</DialogContent></Dialog>

    <Card><CardHeader><CardTitle className="flex items-center gap-2"><RefreshCw className="h-5 w-5 text-primary" />Campaign history</CardTitle><p className="text-sm text-muted-foreground">Campaigns are paginated. Draft, prepared, and paused recipients can be adjusted. Cancelled or failed campaigns allow recipient-list cleanup only.</p></CardHeader><CardContent>{isLoading ? <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div> : campaigns.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">No campaigns yet.</p> : <><div className="space-y-3">{visibleCampaigns.map(campaign => <div key={campaign.id} className={`grid gap-3 rounded-lg border p-4 lg:grid-cols-[minmax(0,1.4fr)_auto_auto_auto] lg:items-center ${selectedCampaignId === campaign.id ? "border-primary/60 bg-primary/5" : ""}`}><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="truncate font-medium">{campaign.name}</p><Badge variant={campaign.status === "sending" ? "default" : campaign.status === "completed" ? "secondary" : "outline"}>{campaign.status}</Badge></div><p className="mt-1 text-xs text-muted-foreground">{campaign.sentCount} sent · {campaign.failedCount} failed · {campaign.recipientCount} recipients · updated {new Date(campaign.updatedAt).toLocaleString()}</p></div><Button variant="outline" size="sm" onClick={() => loadCampaign(campaign)} disabled={campaign.status !== "draft"} title={campaign.status !== "draft" ? "Only draft content can be edited" : "Edit draft"}>Edit draft</Button><div className="flex flex-wrap gap-2">{campaign.status === "prepared" && <Button size="sm" onClick={() => setStartTarget(campaign)} className="gap-1"><Play className="h-3.5 w-3.5" />Start</Button>}{campaign.status === "sending" && <Button size="sm" variant="outline" onClick={() => actionMutation.mutate({ id: campaign.id, action: "pause" })} className="gap-1"><Pause className="h-3.5 w-3.5" />Pause</Button>}{campaign.status === "paused" && <Button size="sm" variant="outline" onClick={() => actionMutation.mutate({ id: campaign.id, action: "resume" })} className="gap-1"><Play className="h-3.5 w-3.5" />Resume</Button>}</div><div className="flex flex-wrap gap-1"><Button size="sm" variant="ghost" onClick={() => { selectCampaign(campaign); requestAnimationFrame(() => document.getElementById("marketing-recipients")?.scrollIntoView({ behavior: "smooth", block: "start" })); }} className="gap-1"><Users className="h-3.5 w-3.5" />Recipients</Button>{["draft", "prepared", "paused", "sending"].includes(campaign.status) && <Button size="sm" variant="ghost" onClick={() => actionMutation.mutate({ id: campaign.id, action: "cancel" })} className="gap-1 text-destructive"><Square className="h-3.5 w-3.5" />Cancel</Button>}<Button size="sm" variant="ghost" aria-label={`Delete ${campaign.name}`} title={campaign.status === "sending" ? "Pause or cancel sending before deleting" : "Delete campaign"} disabled={campaign.status === "sending"} onClick={() => setDeleteTarget(campaign)} className="text-destructive"><Trash2 className="h-3.5 w-3.5" /></Button></div></div>)}</div><AdminPagination page={Math.min(campaignPage, campaignPages)} pageSize={pageSize} total={campaigns.length} label="campaigns" onPageChange={setCampaignPage} /></>}</CardContent></Card>

    {selectedCampaignId && <Card id="marketing-recipients" className="scroll-mt-6">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4 text-primary" />
            Recipients{activeCampaign ? ` \u00b7 ${activeCampaign.name}` : ""}
          </CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">Admins, banned accounts, and unsubscribed addresses are excluded. Sent or in-progress entries stay protected as delivery history.</p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => refetchRecipients()} disabled={recipientsFetching} className="gap-1">
            <RefreshCw className={`h-3.5 w-3.5 ${recipientsFetching ? "animate-spin" : ""}`} />Refresh
          </Button>
          <Button size="sm" variant="ghost" onClick={reset} className="gap-1"><X className="h-3.5 w-3.5" />Close</Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {recipientCampaignIsTerminal && <p className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm text-muted-foreground">
          This campaign is {activeCampaign?.status}. You may manage its recipient list, but a cancelled or failed campaign cannot be restarted here.
        </p>}
        {recipientEditable && <form className="flex flex-col gap-2 rounded-lg border bg-muted/20 p-3 sm:flex-row" onSubmit={event => {
          event.preventDefault();
          if (recipientEmail.trim() && selectedCampaignId) recipientMutation.mutate({ campaignId: selectedCampaignId, method: "POST", email: recipientEmail.trim() });
        }}>
          <Input type="email" value={recipientEmail} onChange={event => setRecipientEmail(event.target.value)} placeholder="Add a recipient email" autoComplete="off" disabled={recipientMutation.isPending} />
          <Button type="submit" className="gap-1 sm:shrink-0" disabled={!recipientEmail.trim() || recipientMutation.isPending}><Plus className="h-4 w-4" />Add recipient</Button>
        </form>}
        {recipientsLoading ? <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          : recipientsError ? <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
            <p className="font-medium text-destructive">Could not load recipients</p>
            <p className="mt-1 break-words text-muted-foreground">{recipientsQueryError instanceof Error ? recipientsQueryError.message : "Try again."}</p>
            <Button size="sm" variant="outline" className="mt-3" onClick={() => refetchRecipients()}>Try again</Button>
          </div>
          : !recipientData || recipientData.rows.length === 0 ? <p className="py-5 text-center text-sm text-muted-foreground">No active recipients are in this campaign.</p>
            : recipientData.rows.map(row => {
              const canEdit = recipientEditable && row.status === "pending" && row.attempts === 0;
              const canRemove = recipientEditable && ["pending", "failed", "cancelled"].includes(row.status);
              const editing = editingRecipientId === row.id;
              return <div key={row.id} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
                <div className="min-w-0">
                  {editing ? <div className="flex flex-col gap-2 sm:flex-row">
                    <Input type="email" value={editingRecipientEmail} onChange={event => setEditingRecipientEmail(event.target.value)} autoComplete="off" />
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => selectedCampaignId && recipientMutation.mutate({ campaignId: selectedCampaignId, method: "PATCH", recipientId: row.id, email: editingRecipientEmail.trim() })} disabled={!editingRecipientEmail.trim() || recipientMutation.isPending}>Save</Button>
                      <Button size="icon" variant="ghost" aria-label="Cancel recipient edit" onClick={() => { setEditingRecipientId(null); setEditingRecipientEmail(""); }}><X className="h-4 w-4" /></Button>
                    </div>
                  </div> : <>
                    <p className="break-all text-sm font-medium">{row.email}</p>
                    {row.lastError && <p className="mt-1 break-words text-xs text-destructive">{row.lastError}</p>}
                  </>}
                </div>
                <Badge variant="outline" className="w-fit">{row.status}</Badge>
                <div className="flex items-center gap-2 sm:justify-end">
                  <p className="text-xs text-muted-foreground">{row.attempts} attempt{row.attempts === 1 ? "" : "s"}</p>
                  {!editing && <>
                    {canEdit && <Button size="icon" variant="ghost" aria-label={`Edit ${row.email}`} title="Edit unstarted recipient" onClick={() => { setEditingRecipientId(row.id); setEditingRecipientEmail(row.email); }}><Pencil className="h-4 w-4" /></Button>}
                    {canRemove && <Button size="icon" variant="ghost" aria-label={`Remove ${row.email}`} title="Remove recipient from this campaign" onClick={() => selectedCampaignId && recipientMutation.mutate({ campaignId: selectedCampaignId, method: "DELETE", recipientId: row.id })} disabled={recipientMutation.isPending} className="text-destructive"><Trash2 className="h-4 w-4" /></Button>}
                  </>}
                </div>
              </div>;
            })}
        {recipientData && <AdminPagination page={recipientData.page || recipientPage} pageSize={pageSize} total={recipientData.total} label="recipients" onPageChange={setRecipientPage} />}
      </CardContent>
    </Card>}

    <AlertDialog open={Boolean(deleteTarget)} onOpenChange={open => !open && setDeleteTarget(null)}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Delete this campaign?</AlertDialogTitle><AlertDialogDescription>This permanently deletes the campaign and only its recipient log. It does not delete customer accounts, orders, or global unsubscribe choices.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Keep campaign</AlertDialogCancel><AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={event => { event.preventDefault(); if (deleteTarget) { deleteCampaignMutation.mutate(deleteTarget.id); setDeleteTarget(null); } }}>Delete campaign</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>

    <AlertDialog open={Boolean(startTarget)} onOpenChange={open => !open && setStartTarget(null)}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Start this campaign?</AlertDialogTitle><AlertDialogDescription>This will send to {startTarget?.recipientCount || 0} unique recipient(s), at least {startTarget?.sendDelaySeconds || 0} seconds apart, with a daily limit of {startTarget?.dailyLimit || 0}. Emails already sent cannot be undone.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Review again</AlertDialogCancel><AlertDialogAction onClick={event => { event.preventDefault(); if (startTarget) { actionMutation.mutate({ id: startTarget.id, action: "start" }); setStartTarget(null); } }}>Start gradually</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>;
}
