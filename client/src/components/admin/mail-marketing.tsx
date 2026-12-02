import { useMemo, useState } from "react";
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
import { useToast } from "@/hooks/use-toast";
import { AdminPagination } from "@/components/admin/admin-pagination";
import { Megaphone, Eye, Loader2, Mail, Pause, Play, RefreshCw, Save, Send, Square, Users } from "lucide-react";
import { naturalProductCompare } from "@shared/product-sort";

type CampaignForm = {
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
  name: "",
  subject: "New products from {{shopName}}",
  htmlContent: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:0 auto;padding:32px;color:#111827"><p style="color:#0f766e;font-weight:700">{{shopName}}</p><h1>New products are available</h1><p>Here are the latest products selected for you.</p>{{productCards}}<p style="color:#6b7280;font-size:13px">You are receiving this because you previously placed an order with us.</p><p style="font-size:12px"><a href="{{unsubscribeUrl}}">Unsubscribe from product updates</a></p></div>`,
  productIds: [],
  targetStatuses: ["completed"],
  sendDelaySeconds: "60",
  dailyLimit: "100",
  consentAcknowledged: false,
};

function parseArray(value: string): string[] {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []; } catch { return []; }
}

function formFromCampaign(campaign: MarketingCampaign): CampaignForm {
  return {
    name: campaign.name,
    subject: campaign.subject,
    htmlContent: campaign.htmlContent,
    productIds: parseArray(campaign.productIds),
    targetStatuses: parseArray(campaign.targetStatuses),
    sendDelaySeconds: String(campaign.sendDelaySeconds),
    dailyLimit: String(campaign.dailyLimit),
    consentAcknowledged: campaign.consentAcknowledged === 1,
  };
}

function statusLabel(status: string): string {
  return statuses.find(([value]) => value === status)?.[1] || status;
}

export function MailMarketing() {
  const { toast } = useToast();
  const [form, setForm] = useState<CampaignForm>(blankForm);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ subject: string; html: string } | null>(null);
  const [startTarget, setStartTarget] = useState<MarketingCampaign | null>(null);
  const [recipientPage, setRecipientPage] = useState(1);
  const pageSize = 10;

  const { data: products = [] } = useQuery<ProductWithVariants[]>({ queryKey: ["/api/products?admin=true"] });
  const { data: campaigns = [], isLoading } = useQuery<MarketingCampaign[]>({ queryKey: ["/api/admin/marketing/campaigns"], refetchInterval: 10_000 });
  const activeCampaign = campaigns.find(campaign => campaign.id === selectedCampaignId) || null;
  const { data: recipientData } = useQuery<{ rows: MarketingRecipient[]; total: number }>({
    queryKey: ["/api/admin/marketing/campaigns", selectedCampaignId, "recipients", recipientPage],
    enabled: Boolean(selectedCampaignId),
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/marketing/campaigns/${selectedCampaignId}/recipients?page=${recipientPage}&limit=${pageSize}`);
      return response.json();
    },
  });

  const availableProducts = useMemo(() => products
    .filter(product => product.enabled === 1 && !(product.fulfillmentProvider === "mirai" && product.providerAvailable === 0))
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

  const update = <K extends keyof CampaignForm>(key: K, value: CampaignForm[K]) => setForm(current => ({ ...current, [key]: value }));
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
  };
  const loadCampaign = (campaign: MarketingCampaign) => selectCampaign(campaign);
  const reset = () => { setSelectedCampaignId(null); setForm({ ...blankForm, productIds: [], targetStatuses: [...blankForm.targetStatuses] }); setPreview(null); setRecipientPage(1); };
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

  return <div className="space-y-6">
    <Card className="border-amber-500/30 bg-amber-500/5">
      <CardContent className="flex gap-3 pt-6 text-sm"><Megaphone className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" /><div><p className="font-semibold">Safe product-update campaigns</p><p className="mt-1 text-muted-foreground">Drafts never send automatically. Only selected products and order statuses are included, recipients are deduplicated, sending is throttled, and every email contains an unsubscribe link. Test the message before starting.</p></div></CardContent>
    </Card>

    <div className="grid gap-6 xl:grid-cols-[minmax(0,1.35fr)_minmax(320px,.65fr)]">
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><div><CardTitle className="flex items-center gap-2"><Mail className="h-5 w-5 text-primary" />Campaign editor</CardTitle><p className="mt-1 text-sm text-muted-foreground">Create a draft, preview it, and prepare recipients before sending.</p></div><Button variant="outline" onClick={reset} className="gap-2"><RefreshCw className="h-4 w-4" />New draft</Button></CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="marketing-name">Campaign name</Label><Input id="marketing-name" value={form.name} onChange={event => update("name", event.target.value)} placeholder="December product update" disabled={!editable} /></div><div className="space-y-2"><Label htmlFor="marketing-subject">Email subject</Label><Input id="marketing-subject" value={form.subject} onChange={event => update("subject", event.target.value)} placeholder="New products from {{shopName}}" disabled={!editable} /></div></div>
          <div className="space-y-2"><Label>Products to promote</Label><div className="grid max-h-64 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">{availableProducts.length === 0 ? <p className="col-span-full py-5 text-sm text-muted-foreground">No enabled products are currently available.</p> : availableProducts.map(product => <label key={product.id} className="flex min-w-0 cursor-pointer items-start gap-3 rounded-md border border-transparent p-2 hover:border-border hover:bg-muted/30"><Checkbox checked={form.productIds.includes(product.id)} onCheckedChange={() => toggleProduct(product.id)} disabled={!editable} /><span className="min-w-0"><span className="block truncate text-sm font-medium">{product.name}</span><span className="text-xs text-muted-foreground">${Number(product.price).toFixed(2)} · stock {product.stock.toLocaleString()}</span></span></label>)}</div><p className="text-xs text-muted-foreground">{selectedNames.length ? `${selectedNames.length} selected` : "Select at least one active product."}</p></div>
          <div className="space-y-2"><Label>Customers from these order statuses</Label><div className="grid gap-2 sm:grid-cols-2">{statuses.map(([value, label]) => <label key={value} className="flex items-center gap-2 text-sm"><Checkbox checked={form.targetStatuses.includes(value)} onCheckedChange={() => toggleStatus(value)} disabled={!editable} /><span>{label}</span></label>)}</div><p className="text-xs text-muted-foreground">Completed orders are selected by default. Selecting failed or pending orders requires your permission confirmation below.</p></div>
          <div className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="marketing-delay">Delay between emails</Label><Select value={form.sendDelaySeconds} onValueChange={value => update("sendDelaySeconds", value)} disabled={!editable}><SelectTrigger id="marketing-delay"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="30">30 seconds</SelectItem><SelectItem value="60">60 seconds</SelectItem><SelectItem value="120">2 minutes</SelectItem><SelectItem value="300">5 minutes</SelectItem><SelectItem value="900">15 minutes</SelectItem></SelectContent></Select></div><div className="space-y-2"><Label htmlFor="marketing-limit">Daily maximum</Label><Input id="marketing-limit" type="number" min={1} max={500} value={form.dailyLimit} onChange={event => update("dailyLimit", event.target.value)} disabled={!editable} /><p className="text-xs text-muted-foreground">Hard maximum: 500 per Manila calendar day.</p></div></div>
          <div className="space-y-2"><Label htmlFor="marketing-content">HTML email content</Label><Textarea id="marketing-content" value={form.htmlContent} onChange={event => update("htmlContent", event.target.value)} className="min-h-[320px] resize-y font-mono text-xs" disabled={!editable} /><p className="text-xs text-muted-foreground">Use <code>{"{{productCards}}"}</code>, <code>{"{{shopName}}"}</code>, <code>{"{{productName}}"}</code>, <code>{"{{productPrice}}"}</code>, <code>{"{{productDescription}}"}</code>, <code>{"{{productUrl}}"}</code>, and <code>{"{{unsubscribeUrl}}"}</code>.</p></div>
          <label className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm"><Checkbox checked={form.consentAcknowledged} onCheckedChange={value => update("consentAcknowledged", Boolean(value))} disabled={!editable} /><span>I confirm these recipients have permission to receive product updates. I understand that starting a campaign cannot undo emails already sent.</span></label>
          <div className="flex flex-wrap gap-2"><Button onClick={() => saveMutation.mutate()} disabled={!editable || saveMutation.isPending} className="gap-2"><Save className="h-4 w-4" />{saveMutation.isPending ? "Saving..." : "Save draft"}</Button><Button variant="outline" onClick={() => saveBefore("preview")} disabled={!editable || saveMutation.isPending || previewMutation.isPending} className="gap-2"><Eye className="h-4 w-4" />Preview</Button><Button variant="outline" onClick={() => saveBefore("test")} disabled={!editable || saveMutation.isPending || testMutation.isPending} className="gap-2"><Send className="h-4 w-4" />Send test to me</Button><Button variant="secondary" onClick={() => saveBefore("prepare")} disabled={!editable || saveMutation.isPending || prepareMutation.isPending} className="gap-2"><Users className="h-4 w-4" />Prepare recipients</Button></div>
        </CardContent>
      </Card>

      <div className="space-y-6"><Card><CardHeader><CardTitle className="text-base">Preview</CardTitle></CardHeader><CardContent>{preview ? <div className="space-y-3"><p className="rounded-md bg-muted/40 p-3 text-sm"><span className="text-muted-foreground">Subject: </span>{preview.subject}</p><iframe title="Marketing email preview" srcDoc={preview.html} sandbox="allow-same-origin" className="h-[420px] w-full rounded-md border bg-white" /></div> : <div className="flex min-h-[220px] flex-col items-center justify-center text-center text-sm text-muted-foreground"><Eye className="mb-3 h-8 w-8 opacity-40" /><p>Save a draft, then preview it here.</p></div>}</CardContent></Card><Card><CardHeader><CardTitle className="text-base">Delivery estimate</CardTitle></CardHeader><CardContent className="space-y-2 text-sm"><div className="flex justify-between gap-3"><span className="text-muted-foreground">Recipients</span><span className="font-semibold">{activeCampaign?.recipientCount || 0}</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Selected statuses</span><span className="text-right font-medium">{form.targetStatuses.map(statusLabel).join(", ") || "None"}</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Minimum interval</span><span>{form.sendDelaySeconds}s</span></div><div className="flex justify-between gap-3"><span className="text-muted-foreground">Approx. total time</span><span>{activeCampaign?.recipientCount ? `${Math.ceil((activeCampaign.recipientCount * Number(form.sendDelaySeconds)) / 60)} min+` : "—"}</span></div></CardContent></Card></div>
    </div>

    <Card><CardHeader><CardTitle className="flex items-center gap-2"><RefreshCw className="h-5 w-5 text-primary" />Campaign history</CardTitle></CardHeader><CardContent>{isLoading ? <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div> : campaigns.length === 0 ? <p className="py-8 text-center text-sm text-muted-foreground">No campaigns yet.</p> : <div className="space-y-3">{campaigns.map(campaign => <div key={campaign.id} className={`grid gap-3 rounded-lg border p-4 lg:grid-cols-[minmax(0,1.4fr)_auto_auto_auto] lg:items-center ${selectedCampaignId === campaign.id ? "border-primary/60 bg-primary/5" : ""}`}><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="truncate font-medium">{campaign.name}</p><Badge variant={campaign.status === "sending" ? "default" : campaign.status === "completed" ? "secondary" : "outline"}>{campaign.status}</Badge></div><p className="mt-1 text-xs text-muted-foreground">{campaign.sentCount} sent · {campaign.failedCount} failed · {campaign.recipientCount} recipients · updated {new Date(campaign.updatedAt).toLocaleString()}</p></div><Button variant="outline" size="sm" onClick={() => loadCampaign(campaign)} disabled={campaign.status !== "draft"} title={campaign.status !== "draft" ? "Only drafts can be edited" : "Edit draft"}>Edit draft</Button><div className="flex flex-wrap gap-2">{campaign.status === "prepared" && <Button size="sm" onClick={() => setStartTarget(campaign)} className="gap-1"><Play className="h-3.5 w-3.5" />Start</Button>}{campaign.status === "sending" && <Button size="sm" variant="outline" onClick={() => actionMutation.mutate({ id: campaign.id, action: "pause" })} className="gap-1"><Pause className="h-3.5 w-3.5" />Pause</Button>}{campaign.status === "paused" && <Button size="sm" variant="outline" onClick={() => actionMutation.mutate({ id: campaign.id, action: "resume" })} className="gap-1"><Play className="h-3.5 w-3.5" />Resume</Button>}</div><div className="flex flex-wrap gap-2">{["draft", "prepared", "paused", "sending"].includes(campaign.status) && <Button size="sm" variant="ghost" onClick={() => actionMutation.mutate({ id: campaign.id, action: "cancel" })} className="gap-1 text-destructive"><Square className="h-3.5 w-3.5" />Cancel</Button>}{campaign.status !== "draft" && <Button size="sm" variant="ghost" onClick={() => selectCampaign(campaign)} className="gap-1"><Users className="h-3.5 w-3.5" />Recipients</Button>}</div></div>)}</div>}</CardContent></Card>

    {selectedCampaignId && recipientData && <Card><CardHeader><CardTitle className="text-base">Recipient log</CardTitle></CardHeader><CardContent className="space-y-3">{recipientData.rows.length === 0 ? <p className="py-5 text-center text-sm text-muted-foreground">No recipients have been prepared for this campaign.</p> : recipientData.rows.map(row => <div key={row.id} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center"><div className="min-w-0"><p className="break-all text-sm font-medium">{row.email}</p>{row.lastError && <p className="mt-1 break-words text-xs text-destructive">{row.lastError}</p>}</div><Badge variant="outline" className="w-fit">{row.status}</Badge><p className="text-xs text-muted-foreground sm:text-right">{row.attempts} attempt{row.attempts === 1 ? "" : "s"}</p></div>)}<AdminPagination page={recipientPage} pageSize={pageSize} total={recipientData.total} label="recipients" onPageChange={setRecipientPage} /></CardContent></Card>}

    <AlertDialog open={Boolean(startTarget)} onOpenChange={open => !open && setStartTarget(null)}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Start this campaign?</AlertDialogTitle><AlertDialogDescription>This will send to {startTarget?.recipientCount || 0} unique recipient(s), at least {startTarget?.sendDelaySeconds || 0} seconds apart, with a daily limit of {startTarget?.dailyLimit || 0}. Emails already sent cannot be undone.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>Review again</AlertDialogCancel><AlertDialogAction onClick={event => { event.preventDefault(); if (startTarget) { actionMutation.mutate({ id: startTarget.id, action: "start" }); setStartTarget(null); } }}>Start gradually</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>;
}
