import { useEffect, useState, type ReactNode } from "react";

interface RawDataPanelProps {
  /** Changing selectionKey automatically collapses the panel. */
  selectionKey: string;
  title?: string;
  data: unknown;
  pagesLoaded?: number;
  partial?: boolean;
  note?: string;
  children?: ReactNode;
}

export function RawDataPanel({
  selectionKey,
  title = "Raw Data & Technical Details",
  data,
  pagesLoaded,
  partial,
  note,
  children,
}: RawDataPanelProps) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setOpen(false);
    setCopied(false);
  }, [selectionKey]);

  const jsonText = open ? JSON.stringify(data, null, 2) : "";

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(jsonText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section aria-label="Raw Data" className="raw-data-panel">
      <details open={open} onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{title}</summary>
        {open && (
          <div className="raw-data-body">
            {children}
            <div className="raw-data-json-section">
              <div className="raw-data-json-header">
                <span>
                  API Response JSON（僅為現有 API 回傳資料，非完整 DB row
                  {typeof pagesLoaded === "number" ? ` · 已載入 ${pagesLoaded} 頁` : ""}
                  {partial ? " · Partial" : ""}
                  {note ? ` · ${note}` : ""}）
                </span>
                <button type="button" onClick={() => void handleCopy()}>
                  {copied ? "Copied!" : "Copy JSON"}
                </button>
              </div>
              <pre className="raw-data-json">{jsonText}</pre>
            </div>
          </div>
        )}
      </details>
    </section>
  );
}
