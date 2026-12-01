"use client";

import { useEffect, useState } from "react";

/** 页码序列：首尾固定 + 当前页前后 2 个，中间用省略号（≤7 页时全展开） */
function pageList(cur: number, total: number): Array<number | "..."> {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const out: Array<number | "..."> = [1];
  const start = Math.max(2, Math.min(cur - 2, total - 5));
  const end = Math.min(total - 1, Math.max(cur + 2, 6));
  if (start > 2) out.push("...");
  for (let i = start; i <= end; i++) out.push(i);
  if (end < total - 1) out.push("...");
  out.push(total);
  return out;
}

/**
 * 列表分页条（2026-12-01）
 * 样式：共 N 条 · 每页条数下拉 · ‹ 1 2 3 … 111 › · 前往 X 页
 */
export function Pagination({
  total,
  page,
  pageSize = 10,
  onChange,
  onPageSizeChange,
  pageSizeOptions = [10, 20, 50, 100],
  unit = "条",
  className = "",
}: {
  total: number;
  page: number;
  pageSize?: number;
  onChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  pageSizeOptions?: number[];
  unit?: string;
  className?: string;
}) {
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
  const cur = Math.min(Math.max(1, page), totalPages);
  const [jump, setJump] = useState(String(cur));

  useEffect(() => {
    setJump(String(cur));
  }, [cur]);

  const goto = (p: number) => {
    const n = Math.min(Math.max(1, Math.trunc(p) || 1), totalPages);
    if (n !== cur) onChange(n);
  };

  const btn =
    "h-8 min-w-8 rounded-lg bg-gray-50 px-2 text-sm text-gray-600 transition-colors hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40";

  return (
    <div className={`flex flex-wrap items-center justify-end gap-3 text-sm text-gray-500 ${className}`}>
      <span className="whitespace-nowrap">
        共 {total} {unit}
      </span>

      {onPageSizeChange && (
        <select
          value={pageSize}
          onChange={(e) => {
            onPageSizeChange(Number(e.target.value));
            setJump("1");
          }}
          className="h-8 rounded-lg border border-gray-200 bg-white px-2 text-sm text-gray-600 outline-none focus:border-blue-400"
        >
          {pageSizeOptions.map((n) => (
            <option key={n} value={n}>
              {n} {unit}/页
            </option>
          ))}
        </select>
      )}

      <div className="flex items-center gap-1">
        <button type="button" className={btn} disabled={cur <= 1} onClick={() => goto(cur - 1)} aria-label="上一页">
          ‹
        </button>
        {pageList(cur, totalPages).map((p, i) =>
          p === "..." ? (
            <span key={`gap-${i}`} className="px-1 text-gray-400">
              ···
            </span>
          ) : (
            <button
              key={p}
              type="button"
              onClick={() => goto(p)}
              aria-current={p === cur ? "page" : undefined}
              className={`h-8 min-w-8 rounded-lg px-2 text-sm transition-colors ${
                p === cur ? "bg-blue-600 font-medium text-white" : "bg-gray-50 text-gray-600 hover:bg-gray-100"
              }`}
            >
              {p}
            </button>
          ),
        )}
        <button type="button" className={btn} disabled={cur >= totalPages} onClick={() => goto(cur + 1)} aria-label="下一页">
          ›
        </button>
      </div>

      <label className="flex items-center gap-1.5 whitespace-nowrap">
        前往
        <input
          value={jump}
          onChange={(e) => setJump(e.target.value.replace(/[^\d]/g, ""))}
          onKeyDown={(e) => {
            if (e.key === "Enter") goto(Number(jump));
          }}
          onBlur={() => goto(Number(jump))}
          className="h-8 w-14 rounded-lg border border-gray-200 px-2 text-center text-sm outline-none focus:border-blue-400"
          aria-label="跳转页码"
        />
        页
      </label>
    </div>
  );
}
