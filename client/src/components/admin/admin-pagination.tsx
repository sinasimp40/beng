import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";

type AdminPaginationProps = {
  page: number;
  pageSize?: number;
  total: number;
  onPageChange: (page: number) => void;
  label?: string;
};

export function AdminPagination({ page, pageSize = 10, total, onPageChange, label = "items" }: AdminPaginationProps) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);
  return <div className="flex flex-col gap-3 border-t pt-4 text-sm sm:flex-row sm:items-center sm:justify-between">
    <p className="text-muted-foreground">Showing {start}–{end} of {total} {label}</p>
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" className="gap-1" onClick={() => onPageChange(page - 1)} disabled={page <= 1}><ChevronLeft className="h-4 w-4" />Previous</Button>
      <span className="min-w-16 text-center tabular-nums text-muted-foreground">{page} / {pages}</span>
      <Button type="button" variant="outline" size="sm" className="gap-1" onClick={() => onPageChange(page + 1)} disabled={page >= pages}>Next<ChevronRight className="h-4 w-4" /></Button>
    </div>
  </div>;
}